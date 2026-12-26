//! `mailview selftest '<json>'`: checks against real Gmail, run by hand.
//!
//! The command talks to the running app over its private socket (mode 600). It is not an MCP
//! tool: Claude's MCP bridge only forwards JSON-RPC, and this line has no "jsonrpc" key.
//! Mail goes only from one Mailview account to another Mailview account.

use crate::{accounts, do_send, extras, features, mail::header, mime, now_ms, App, SendReq};
use serde_json::{json, Value};
use std::sync::Arc;

fn own(email: &str) -> Result<(), String> {
    if accounts().iter().any(|a| a.email.eq_ignore_ascii_case(email)) {
        Ok(())
    } else {
        Err(format!("{email} is not a Mailview account. Self-tests write only to your own accounts."))
    }
}

pub async fn run(app: &Arc<App>, t: &Value) -> Value {
    let r = match t["test"].as_str().unwrap_or("") {
        "notify" => notify(app),
        "send" => send(app, t).await,
        "queue" => queue(app, t).await,
        "drafts" => drafts(app, t).await,
        "draftedit" => draft_edit(app, t).await,
        "draftfiles" => draft_files(app, t).await,
        "signatures" => signatures(app).await,
        "inlineimages" => inline_images(app, t).await,
        "messageid" => message_id(app, t).await,
        "calendar" => calendar_check(app).await,
        "event" => event(app, t).await,
        "chat" => chat_check(app).await,
        other => Err(format!("Unknown test: {other}. Use notify, send, queue, drafts, draftedit, draftfiles, signatures, inlineimages, messageid, calendar, event or chat.")),
    };
    match r {
        Ok(v) => json!({ "ok": true, "result": v }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// Chat access per account and the number of conversations. No chat text.
async fn chat_check(app: &App) -> Result<Value, String> {
    let errors = crate::chat::refresh(app).await;
    let list = crate::chat::list(app);
    let status = crate::chat::status(app).await;
    let rows: Vec<Value> = status.iter().map(|s| {
        let e = s["email"].as_str().unwrap_or("");
        json!({ "account": e, "chat": s["chat"], "error": s["error"],
            "conversations": list.iter().filter(|c| c["account"] == e).count(),
            "unread": list.iter().filter(|c| c["account"] == e && c["unread"] == true).count() })
    }).collect();
    Ok(json!({ "accounts": rows, "errors": errors }))
}

fn notify(app: &App) -> Result<Value, String> {
    use tauri_plugin_notification::NotificationExt;
    let state = app.handle.desktop()?.notification().permission_state().map(|s| format!("{s:?}")).unwrap_or_else(|e| e.to_string());
    extras::notify(app, "Mailview test", "If you can read this, notifications work.");
    Ok(json!({ "permission": state }))
}

/// { from, to, subject?, text?, files?: [paths] } -> sends, then reads back the From header Gmail stored.
async fn send(app: &App, t: &Value) -> Result<Value, String> {
    let s = |k: &str| t[k].as_str().unwrap_or("").to_string();
    own(&s("from"))?;
    own(&s("to"))?;
    let uploads: Vec<extras::Upload> = t["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p.as_str())
        .map(|p| extras::Upload {
            filename: std::path::Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            mime_type: extras::mime_for(p),
            data: None,
            path: Some(p.to_string()),
        })
        .collect();
    let subject = if s("subject").is_empty() { format!("Mailview self-test {}", now_ms()) } else { s("subject") };
    let mut req = SendReq {
        account: s("from"),
        from: s("from"),
        to: s("to"),
        cc: String::new(),
        bcc: String::new(),
        subject: subject.clone(),
        html: mail_html(&s("text")),
        thread_id: None,
        in_reply_to: String::new(),
        references: String::new(),
        forward_attachments: vec![],
        remind_at: None,
        draft_id: None,
        draft_message_id: None,
        uploads,
        meta: Value::Null,
        send_id: Some(crate::new_message_id(&s("from"))),
        prior: None, replaces: Vec::new(),
    };
    let started = now_ms();
    let r = crate::send_or_queue(app, req.clone(), None).await?;
    if r["queued"] == true {
        return Ok(r);
    }
    let id = r["id"].as_str().unwrap_or("");
    // The same send again, as the queue would after a timeout: it must find the first copy.
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    let again = do_send(app, &mut req, None, Some(started)).await?;
    let no_duplicate = again["alreadySent"].as_bool() == Some(true) && again["id"] == r["id"];
    let m = app.gmail.get(&s("from"), &format!("/messages/{id}?format=metadata&metadataHeaders=From")).await.map_err(|e| e.message)?;
    let full = app.gmail.get(&s("from"), &format!("/messages/{id}?format=full")).await.map_err(|e| e.message)?;
    let files: Vec<Value> = full["payload"]["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| !p["filename"].as_str().unwrap_or("").is_empty())
        .map(|p| json!({ "name": p["filename"], "size": p["body"]["size"] }))
        .collect();
    Ok(json!({ "noDuplicateOnRetry": no_duplicate, "id": id, "threadId": r["threadId"], "subject": subject, "from": header(&m["payload"]["headers"], "From"), "files": files, "sizeEstimate": full["sizeEstimate"] }))
}

fn mail_html(text: &str) -> String {
    let t = if text.is_empty() { "This is an automatic Mailview self-test. You can delete it." } else { text };
    format!("<div dir=\"ltr\">{}</div>", crate::mail::escape_html(t))
}

/// { account, thread_id }: star then unstar the thread through the offline queue, and check each step.
async fn queue(app: &App, t: &Value) -> Result<Value, String> {
    let (account, id) = (t["account"].as_str().unwrap_or(""), t["thread_id"].as_str().unwrap_or(""));
    own(account)?;
    let path = format!("/threads/{id}/modify");
    let labels = |v: &Value| v["messages"].as_array().into_iter().flatten().flat_map(|m| m["labelIds"].as_array().cloned().unwrap_or_default()).filter_map(|l| l.as_str().map(String::from)).collect::<Vec<_>>();
    let mut steps = vec![];
    for (op, want) in [("addLabelIds", true), ("removeLabelIds", false)] {
        extras::queue_ops(app, account, id, vec![(path.clone(), json!({ op: ["STARRED"] }))], app.store.label_cursor(account, id).as_deref(), None, false);
        let waiting = extras::pending_ops(app);
        extras::flush_ops(app).await;
        let after = extras::pending_ops(app);
        let th = app.gmail.get(account, &format!("/threads/{id}?format=minimal")).await.map_err(|e| e.message)?;
        let starred = labels(&th).iter().any(|l| l == "STARRED");
        steps.push(json!({ "op": op, "queuedBeforeFlush": waiting, "queuedAfterFlush": after, "starred": starred, "pass": starred == want && after == 0 && waiting >= 1 }));
    }
    crate::refresh_threads(app, account, vec![id.to_string()], false).await;
    Ok(json!({ "steps": steps }))
}

/// { account, thread_id }: make a draft in the thread, delete it, restore it (undo), then delete it for good.
async fn drafts(app: &App, t: &Value) -> Result<Value, String> {
    let (account, id) = (t["account"].as_str().unwrap_or(""), t["thread_id"].as_str().unwrap_or(""));
    own(account)?;
    let count = || async {
        let j = app.gmail.get(account, "/drafts?maxResults=500").await.map_err(|e| e.message)?;
        Ok::<usize, String>(j["drafts"].as_array().map(|l| l.iter().filter(|d| d["message"]["threadId"] == id).count()).unwrap_or(0))
    };
    let raw = mime::build(&mime::Outgoing {
        from: account.to_string(),
        to: account,
        cc: "",
        bcc: "",
        subject: "Mailview self-test draft",
        html: "<div>Self-test draft. Mailview deletes it.</div>",
        in_reply_to: "",
        references: "",
        attachments: vec![],
        calendar: None,
    });
    app.gmail
        .post(account, "/drafts", &json!({ "message": { "raw": crate::gmail::b64url(raw.as_bytes()), "threadId": id } }))
        .await
        .map_err(|e| e.message)?;
    let made = count().await?;
    let saved = features::delete_drafts(app, account, id, None).await?;
    let after_delete = count().await?;
    features::restore_drafts(app, account, saved).await?;
    let after_undo = count().await?;
    features::delete_drafts(app, account, id, None).await?;
    let end = count().await?;
    Ok(json!({ "made": made, "afterDelete": after_delete, "afterUndo": after_undo, "atEnd": end, "pass": made >= 1 && after_delete == 0 && after_undo == made && end == 0 }))
}

/// { account }: autosave path. Save a new draft, change it, reopen it, then delete it.
async fn draft_edit(app: &App, t: &Value) -> Result<Value, String> {
    let account = t["account"].as_str().unwrap_or("");
    own(account)?;
    let req = |text: &str, draft: Option<String>| SendReq {
        account: account.into(),
        from: account.into(),
        to: account.into(),
        cc: String::new(),
        bcc: String::new(),
        subject: "Mailview self-test draft edit".into(),
        html: mail_html(text),
        thread_id: None,
        in_reply_to: String::new(),
        references: String::new(),
        forward_attachments: vec![],
        remind_at: None,
        draft_id: draft,
        draft_message_id: None,
        uploads: vec![],
        meta: json!({ "text": text, "html": crate::mail::escape_html(text), "mode": "new" }),
        send_id: None,
        prior: None, replaces: Vec::new(),
    };
    let first = features::save_draft(app, req("First text", None)).await?;
    let id = first["draftId"].as_str().unwrap_or("").to_string();
    let second = features::save_draft(app, req("Second text", Some(id.clone()))).await?;
    let thread = second["threadId"].as_str().unwrap_or("").to_string();
    let opened = features::open_draft(app, account, &thread).await?;
    let in_gmail = app.gmail.get(account, &format!("/drafts/{id}?format=full")).await.map_err(|e| e.message)?;
    let snippet = in_gmail["message"]["snippet"].as_str().unwrap_or("").to_string();
    features::delete_draft(app, account, &id).await?;
    let gone = app.gmail.get(account, &format!("/drafts/{id}")).await.is_err();
    let pass = second["draftId"] == first["draftId"] && opened["text"] == "Second text" && snippet.contains("Second text") && gone;
    Ok(json!({ "sameDraft": second["draftId"] == first["draftId"], "reopenedText": opened["text"], "gmailSnippet": snippet, "deleted": gone, "pass": pass }))
}

/// { account, send? }: a draft made outside Mailview (like `gog gmail drafts create --attach`)
/// keeps its file when Mailview opens it, saves it twice and sends it. The draft is made in
/// `account` to `account`. Nothing is sent unless "send": true (then it goes to `account` only).
async fn draft_files(app: &App, t: &Value) -> Result<Value, String> {
    let account = t["account"].as_str().unwrap_or("");
    own(account)?;
    let file = extras::Upload { filename: "mailview-selftest.txt".into(), mime_type: "text/plain".into(), data: Some("TWFpbHZpZXcgc2VsZi10ZXN0IGZpbGUK".into()), path: None };
    let req = |text: &str, draft: Option<String>, atts: Vec<crate::FwdAtt>, uploads: Vec<extras::Upload>| SendReq {
        account: account.into(),
        from: account.into(),
        to: account.into(),
        cc: String::new(),
        bcc: String::new(),
        subject: "Mailview self-test draft with a file".into(),
        html: mail_html(text),
        thread_id: None,
        in_reply_to: String::new(),
        references: String::new(),
        forward_attachments: atts,
        remind_at: None,
        draft_id: draft,
        draft_message_id: None,
        uploads,
        meta: json!({ "text": text, "html": crate::mail::escape_html(text), "mode": "new" }),
        send_id: None,
        prior: None, replaces: Vec::new(),
    };
    let has_file = |m: &Value| features::files_of(m).iter().any(|f| f.filename == "mailview-selftest.txt");
    // 1. A draft with a file, made straight through the Gmail API: Mailview has no copy of it.
    let raw = crate::build_raw(app, &req("Made outside", None, vec![], vec![file]), None, true).await?;
    let made = app.gmail.post(account, "/drafts", &json!({ "message": { "raw": crate::gmail::b64url(raw.as_bytes()) } })).await.map_err(|e| e.message)?;
    let id = made["id"].as_str().unwrap_or("").to_string();
    let thread = made["message"]["threadId"].as_str().unwrap_or("").to_string();
    let out = async {
        // 2. Open it as the composer does.
        let opened = features::open_draft(app, account, &thread).await?;
        let first: Vec<crate::FwdAtt> = serde_json::from_value(opened["atts"].clone()).unwrap_or_default();
        // 3. Edit and save twice, each time with the refs the save gave back.
        let s1 = features::save_draft(app, req("Edited once", Some(id.clone()), first.clone(), vec![])).await?;
        let a1: Vec<crate::FwdAtt> = serde_json::from_value(s1["atts"].clone()).unwrap_or_default();
        let s2 = features::save_draft(app, req("Edited twice", Some(id.clone()), a1.clone(), vec![])).await?;
        let a2: Vec<crate::FwdAtt> = serde_json::from_value(s2["atts"].clone()).unwrap_or_default();
        let now = app.gmail.get(account, &format!("/drafts/{id}?format=full")).await.map_err(|e| e.message)?;
        // 4. The message a send would build: with fresh refs, and with stale refs from step 2.
        let fresh = crate::build_raw(app, &req("Edited twice", Some(id.clone()), a2.clone(), vec![]), None, true).await?;
        let stale = crate::build_raw(app, &req("Edited twice", Some(id.clone()), first.clone(), vec![]), None, true).await?;
        let in_raw = |r: &str| r.contains("multipart/mixed") && r.contains("mailview-selftest.txt");
        let mut sent_has_file = Value::Null;
        if t["send"].as_bool() == Some(true) {
            let mut edited = req("Edited twice", Some(id.clone()), a2.clone(), vec![]);
            let r = do_send(app, &mut edited, None, None).await?;
            edited.draft_message_id = s2["draftMessageId"].as_str().map(String::from);
            crate::after_send(app, &edited, &r).await;
            let m = app.gmail.get(account, &format!("/messages/{}?format=full", r["id"].as_str().unwrap_or(""))).await.map_err(|e| e.message)?;
            sent_has_file = json!(has_file(&m));
        }
        let pass = first.len() == 1 && a1.len() == 1 && a2.len() == 1 && has_file(&now["message"]) && in_raw(&fresh) && in_raw(&stale) && sent_has_file != json!(false);
        Ok::<Value, String>(json!({
            "openedFiles": first.len(), "afterSave1": a1.len(), "afterSave2": a2.len(),
            "refsMoved": a2.first().map(|a| a.message_id != first[0].message_id),
            "gmailDraftHasFile": has_file(&now["message"]), "sendHasFile": in_raw(&fresh), "sendWithOldRefsHasFile": in_raw(&stale),
            "sentHasFile": sent_has_file, "pass": pass,
        }))
    }
    .await;
    if t["send"].as_bool() != Some(true) {
        let _ = features::delete_draft(app, account, &id).await;
    }
    out
}

/// { account }: a message with an inline image (made as a draft in `account`) is forwarded:
/// the message a send would build keeps the image inline (multipart/related, same Content-ID).
/// Nothing is sent; the draft is deleted.
async fn inline_images(app: &App, t: &Value) -> Result<Value, String> {
    let account = t["account"].as_str().unwrap_or("");
    own(account)?;
    // A 1x1 PNG.
    let png = crate::gmail::b64url_decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg");
    let raw = mime::build(&mime::Outgoing {
        from: account.into(), to: account, cc: "", bcc: "", subject: "Mailview self-test inline image",
        html: "<div>Picture:</div><img src=\"cid:mv_selftest_1\">", in_reply_to: "", references: "",
        attachments: vec![mime::Attachment { filename: "pixel.png".into(), mime_type: "image/png".into(), data: png, content_id: Some("mv_selftest_1".into()) }],
        calendar: None,
    });
    let made = app.gmail.post(account, "/drafts", &json!({ "message": { "raw": crate::gmail::b64url(raw.as_bytes()) } })).await.map_err(|e| e.message)?;
    let id = made["id"].as_str().unwrap_or("").to_string();
    let out = async {
        let d = app.gmail.get(account, &format!("/drafts/{id}?format=full")).await.map_err(|e| e.message)?;
        let thread = crate::mail::thread_full(account, &json!({ "messages": [d["message"]] }));
        let inline = thread["messages"][0]["inline"].clone();
        let refs: Vec<crate::FwdAtt> = features::files_of(&d["message"]).into_iter().filter(|f| f.content_id.is_some()).collect();
        let fwd = SendReq {
            account: account.into(), from: account.into(), to: account.into(), cc: String::new(), bcc: String::new(),
            subject: "Fwd: Mailview self-test inline image".into(),
            html: format!("<div>Fwd</div>{}", thread["messages"][0]["html"].as_str().unwrap_or("")),
            thread_id: None, in_reply_to: String::new(), references: String::new(),
            forward_attachments: refs.clone(), remind_at: None, draft_id: None, draft_message_id: None, uploads: vec![], meta: Value::Null, send_id: None,
            prior: None, replaces: Vec::new(),
        };
        let built = crate::build_raw(app, &fwd, None, true).await?;
        // The HTML is base64 in the message: check the cid in the HTML that goes in.
        let ok = built.contains("multipart/related") && built.contains("Content-ID: <mv_selftest_1>") && fwd.html.contains("cid:mv_selftest_1");
        Ok::<Value, String>(json!({
            "inlineListed": inline.as_array().map(|l| l.len()).unwrap_or(0), "refs": refs.len(), "refCid": refs.first().and_then(|r| r.content_id.clone()),
            "related": built.contains("multipart/related"), "contentId": built.contains("Content-ID: <mv_selftest_1>"), "htmlHasCid": fwd.html.contains("cid:mv_selftest_1"),
            "forwardKeepsImageInline": ok, "pass": ok && refs.len() == 1,
        }))
    }
    .await;
    let _ = features::delete_draft(app, account, &id).await;
    out
}

/// { account }: Gmail keeps Mailview's X-Mailview-Send-Id header (what a send retry looks for).
/// Uses a draft, sends nothing, deletes the draft. Finding it in Sent needs a real send ("send").
async fn message_id(app: &App, t: &Value) -> Result<Value, String> {
    let account = t["account"].as_str().unwrap_or("");
    own(account)?;
    let id = crate::new_message_id(account);
    let req = SendReq {
        account: account.into(), from: account.into(), to: account.into(), cc: String::new(), bcc: String::new(),
        subject: "Mailview self-test Message-ID".into(), html: mail_html("Message-ID check"), thread_id: None,
        in_reply_to: String::new(), references: String::new(), forward_attachments: vec![], remind_at: None,
        draft_id: None, draft_message_id: None, uploads: vec![], meta: Value::Null, send_id: Some(id.clone()),
        prior: None, replaces: Vec::new(),
    };
    let raw = crate::build_raw(app, &req, None, true).await?;
    let made = app.gmail.post(account, "/drafts", &json!({ "message": { "raw": crate::gmail::b64url(raw.as_bytes()) } })).await.map_err(|e| e.message)?;
    let draft = made["id"].as_str().unwrap_or("").to_string();
    let out = async {
        let m = app.gmail.get(account, &format!("/messages/{}?format=metadata&metadataHeaders=X-Mailview-Send-Id", made["message"]["id"].as_str().unwrap_or(""))).await.map_err(|e| e.message)?;
        let kept = header(&m["payload"]["headers"], "X-Mailview-Send-Id");
        Ok::<Value, String>(json!({ "headerKept": kept == id, "pass": kept == id }))
    }
    .await;
    let _ = features::delete_draft(app, account, &draft).await;
    out
}

/// Read only: per send-as address, whether Gmail gives a signature (length, not the text) and
/// where the reply signature comes from.
async fn signatures(app: &App) -> Result<Value, String> {
    let mut out = vec![];
    for a in accounts() {
        let j = app.gmail.get(&a.email, "/settings/sendAs").await.map_err(|e| e.message)?;
        let reply = crate::config()["replySignatures"].clone();
        for s in j["sendAs"].as_array().into_iter().flatten() {
            let email = s["sendAsEmail"].as_str().unwrap_or("");
            out.push(json!({
                "account": a.email, "address": email, "default": s["isDefault"],
                "gmailSignatureChars": s["signature"].as_str().map(|x| x.len()).unwrap_or(0),
                "replySignature": if reply[email].is_string() { "Mailview setting" } else { "same as Gmail signature" },
            }));
        }
    }
    Ok(json!({ "addresses": out }))
}

/// Calendar access per account, and how many events each has in the next 7 days.
async fn calendar_check(app: &App) -> Result<Value, String> {
    let status = crate::calendar::status(app).await;
    let mut out = vec![];
    for a in status {
        let email = a["email"].as_str().unwrap_or("").to_string();
        let mut row = json!({ "account": email, "calendar": a["calendar"] });
        if a["calendar"].as_bool().unwrap_or(false) {
            let j = crate::calendar::list(app, &[email.clone()], now_ms(), now_ms() + 7 * 86_400_000, false).await;
            row["eventsNext7Days"] = json!(j["events"].as_array().map(|l| l.len()).unwrap_or(0));
            row["errors"] = j["errors"].clone();
        }
        out.push(row);
    }
    Ok(json!({ "accounts": out }))
}

/// { from, to }: `from` invites `to` (both Mailview accounts) to a 15-minute event tomorrow
/// with Google Meet. `to` answers "maybe" in its calendar, `from` must see it, then the event
/// is deleted without a cancellation mail.
async fn event(app: &App, t: &Value) -> Result<Value, String> {
    let s = |k: &str| t[k].as_str().unwrap_or("").to_string();
    let (from, to) = (s("from"), s("to"));
    own(&from)?;
    own(&to)?;
    if from.eq_ignore_ascii_case(&to) {
        return Err("Use two different Mailview accounts.".into());
    }
    let start = (now_ms() / 3_600_000 + 24) * 3_600_000;
    let req = crate::calendar::EventReq {
        account: from.clone(),
        summary: format!("Mailview self-test event {}", now_ms()),
        start_ms: start,
        minutes: 15,
        guests: to.clone(),
        description: "Automatic Mailview self-test. Mailview deletes it.".into(),
        meet: true,
        ..Default::default()
    };
    let made = crate::calendar::create(app, &req).await?;
    let id = made["id"].as_str().unwrap_or("").to_string();
    let uid = made["iCalUID"].as_str().unwrap_or("").to_string();
    let result = async {
        let mut seen = false;
        for _ in 0..15 {
            if crate::calendar::find_by_uid(app, &to, &uid, "").await?.is_some() { seen = true; break; }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
        let answered = if seen { crate::calendar::rsvp(app, &to, &uid, "", "maybe", &[to.to_lowercase()]).await?.is_some() } else { false };
        let mut organizer_sees = String::new();
        for _ in 0..10 {
            let ev = crate::calendar::get(app, &from, &id).await?;
            organizer_sees = ev["attendees"].as_array().into_iter().flatten().find(|a| a["email"].as_str().map(|e| e.eq_ignore_ascii_case(&to)).unwrap_or(false)).and_then(|a| a["responseStatus"].as_str()).unwrap_or("").to_string();
            if organizer_sees == "tentative" { break; }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
        Ok::<Value, String>(json!({ "inGuestCalendar": seen, "guestAnswered": answered, "organizerSees": organizer_sees }))
    }
    .await;
    let deleted = crate::calendar::delete(app, &from, &id, false).await.is_ok();
    let r = result?;
    let meet = made["meet"].as_str().unwrap_or("").to_string();
    let pass = r["inGuestCalendar"] == true && r["guestAnswered"] == true && r["organizerSees"] == "tentative" && !meet.is_empty() && deleted;
    Ok(json!({ "event": id, "meet": meet, "steps": r, "deleted": deleted, "pass": pass }))
}

/// The CLI side: send one line to the running app and print the answer.
#[cfg(unix)]
pub fn cli() -> i32 {
    use std::io::{BufRead, BufReader, Write};
    let arg = std::env::args().nth(2).unwrap_or_default();
    let Ok(t) = serde_json::from_str::<Value>(&arg) else {
        eprintln!("Usage: mailview selftest '{{\"test\":\"notify\"}}'  (tests: notify, send, queue, drafts, calendar, event)");
        return 2;
    };
    let Ok(mut s) = std::os::unix::net::UnixStream::connect(crate::mcp::socket_path()) else {
        eprintln!("Mailview is not running.");
        return 1;
    };
    let _ = writeln!(s, "{}", json!({ "selftest": t }));
    let mut line = String::new();
    let _ = BufReader::new(s).read_line(&mut line);
    println!("{}", line.trim());
    if line.contains("\"ok\":true") { 0 } else { 1 }
}

#[cfg(not(unix))]
pub fn cli() -> i32 {
    eprintln!("selftest needs a Unix socket.");
    1
}
