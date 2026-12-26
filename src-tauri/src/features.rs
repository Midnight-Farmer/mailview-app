//! Snooze and reminders, send later, unsubscribe, invite replies, Gmail drafts,
//! and the background jobs that run them. Snoozes and scheduled sends live in
//! the local cache. On a paired Mac, send later is held on the host instead.
//! The jobs run while the process is up: closing the window or ⌘Q hides it;
//! Stop Mailview completely is what quits.

use crate::gmail::{b64url, b64url_decode, check_id, Res};
use crate::mail::{escape_html, header};
use crate::{accounts, do_send, fetch_body, known, list_ids, modify_thread, now_ms, refresh_threads, send_as_for, stale, App, SendReq};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

pub const SNOOZE_LABEL: &str = "Mailview/Snoozed";

/// Label id for a label name, read from Gmail once per account. `create` makes it if missing.
pub async fn label_id(app: &App, account: &str, name: &str, create: bool) -> Res<Option<String>> {
    if let Some(id) = app.labels.lock().unwrap().get(account).and_then(|m| m.get(name)).cloned() {
        return Ok(Some(id));
    }
    let j = app.gmail.get(account, "/labels").await?;
    let map: std::collections::HashMap<String, String> = j["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| Some((l["name"].as_str()?.to_string(), l["id"].as_str()?.to_string())))
        .collect();
    let found = map.get(name).cloned();
    app.labels.lock().unwrap().insert(account.to_string(), map);
    if found.is_some() || !create {
        return Ok(found);
    }
    let r = app
        .gmail
        .post(account, "/labels", &json!({ "name": name, "labelListVisibility": "labelShow", "messageListVisibility": "show" }))
        .await?;
    let id = r["id"].as_str().ok_or("Gmail did not create the label")?.to_string();
    app.labels.lock().unwrap().entry(account.to_string()).or_default().insert(name.to_string(), id.clone());
    Ok(Some(id))
}

/// Take a thread out of the inbox until `until` (ms). kind: "snooze" or "remind" (only if no reply).
pub async fn snooze(app: &App, account: &str, id: &str, until: i64, kind: &str) -> Res<()> {
    check_id(id)?;
    known(account)?;
    let lid = label_id(app, account, SNOOZE_LABEL, true).await?.unwrap_or_default();
    modify_thread(app, account, id, vec![lid], vec!["INBOX".into()], None, None).await?;
    app.store.set_snooze(account, id, until, kind);
    let _ = app.handle.emit("changed", account);
    Ok(())
}

pub async fn unsnooze(app: &App, account: &str, id: &str, back_to_inbox: bool) -> Res<()> {
    check_id(id)?;
    known(account)?;
    let lid = label_id(app, account, SNOOZE_LABEL, false).await?.unwrap_or_default();
    let add = if back_to_inbox { vec!["INBOX".to_string(), "UNREAD".to_string()] } else { vec![] };
    let remove = if lid.is_empty() { vec![] } else { vec![lid] };
    if !add.is_empty() || !remove.is_empty() {
        modify_thread(app, account, id, add, remove, None, None).await?;
    }
    app.store.clear_snooze(account, id);
    let _ = app.handle.emit("changed", account);
    Ok(())
}

/// A snooze is due: put the thread back. A reminder whose thread got a reply is already in the inbox.
async fn wake(app: &App, account: &str, id: &str, kind: &str) {
    refresh_threads(app, account, vec![id.to_string()], false).await;
    let row = app.store.get(account, id);
    let in_inbox = row.as_ref().map(|r| r.labels.iter().any(|l| l == "INBOX")).unwrap_or(false);
    if unsnooze(app, account, id, !in_inbox).await.is_ok() {
        let subject = row.map(|r| r.subject).unwrap_or_default();
        let msg = match (kind, in_inbox) {
            ("remind", false) => format!("No reply yet: {subject}"),
            ("remind", true) => format!("Got a reply: {subject}"),
            _ => format!("Back from snooze: {subject}"),
        };
        let _ = app.handle.emit("notice", json!({ "message": msg, "account": account, "id": id }));
    }
}

pub fn schedule(app: &App, mut req: SendReq, at: i64) -> Res<Value> {
    req.send_id.get_or_insert_with(|| crate::new_message_id(&req.from));
    let row = enqueue(app, req, at, false)?;
    if row["attempted"] == true || row["cancelled"] == true || row["alreadySent"] == true {
        return Ok(row);
    }
    Ok(row["sid"].clone())
}

pub fn enqueue(app: &App, mut req: SendReq, at: i64, undo: bool) -> Res<Value> {
    req.check_ids()?;
    let row = app.store.add_scheduled(&mut req, at, undo, None)?;
    app.send_wake.notify_one();
    let _ = app.handle.emit("changed", &req.account);
    Ok(row)
}

/// After a failed scheduled send: (wait in ms, hold it, notice to show).
/// Offline: try every minute, without end (it is sent when the network is back).
/// Other errors: 6 tries 5 minutes apart, then hold it in Send later for the user to fix.
pub fn retry_plan(offline: bool, tries: i64, err: &str) -> (i64, bool, Option<String>) {
    if offline {
        return (60_000, false, (tries == 1).then(|| "No connection. Mailview sends it when Gmail answers".to_string()));
    }
    if tries >= 6 {
        return (0, true, Some(format!("Not sent after 6 tries ({err}). It waits in Send later")));
    }
    (300_000, false, (tries == 1).then(|| format!("Scheduled send failed ({err}). Mailview tries again every 5 min")))
}

fn send_retry(undo: bool, tries: i64, err: &str) -> (i64, bool, Option<String>) {
    if err == crate::DRAFT_GONE || err == crate::DRAFT_UNSURE { return (0, true, Some(err.into())); }
    if err == crate::gmail::RATE_LIMIT { return (60_000, false, (tries == 1).then(|| err.into())); }
    let offline = crate::extras::is_offline(err);
    if err.starts_with(crate::INVALID_FROM) || err.starts_with(crate::MISSING_FILE) || (undo && !offline) {
        return (0, true, Some(format!("Not sent: {err}. It waits in Send later")));
    }
    retry_plan(offline, tries, err)
}

// These are elapsed deadlines, not additive delays. A restart looks once
// immediately and resumes at the next deadline, never at the POST.
const SENT_CHECKS: [i64; 7] = [10_000, 30_000, 90_000, 300_000, 900_000, 3_600_000, 21_600_000];

fn next_check(summary: &mut Value, now: i64) -> bool {
    let start = summary["checkStart"].as_i64().unwrap_or(now);
    let elapsed = now - start;
    let alarm = elapsed >= 90_000 && summary["held"] != true;
    let held = alarm || summary["held"] == true;
    summary["uncertain"] = json!(true);
    summary["checkStart"] = json!(start);
    summary["checked"] = json!(elapsed);
    summary["checkAt"] = json!(SENT_CHECKS.iter().find(|&&ms| ms > elapsed).map(|ms| start + ms));
    summary["held"] = json!(held);
    summary["error"] = if held { json!(crate::UNCONFIRMED) } else { Value::Null };
    alarm
}

async fn attempt(app: &App, req: &SendReq, sid: i64, since: Option<i64>, summary: &Value) -> Res<Value> {
    let checking = summary["uncertain"] == true;
    if checking || summary["rateLimited"] == true {
        let account = req.prior.as_ref().map_or(&req.account, |p| &p.account);
        let id = req.send_id.as_deref().ok_or("Invalid send ID.")?;
        let lookup = crate::already_sent(app, account, id, req.thread_id.as_deref(), true).await;
        match lookup {
            Ok(Some(mut found)) => {
                found["alreadySent"] = json!(true);
                return Ok(found);
            }
            // Even a previously confirmed edit cannot authorize a background re-send.
            _ if checking => return Err(crate::UNCONFIRMED.into()),
            Err(_) => return Err(crate::gmail::RATE_LIMIT.into()),
            Ok(None) => {}
        }
    }
    crate::deliver(app, req, None, since, Some(sid)).await
}

pub async fn send_claim(app: &App, sid: i64, at: i64, claim: crate::store::SendClaim) -> Res<Value> {
    let mut summary = claim.summary;
    let undo = summary["undo"] == true;
    let req = serde_json::from_str::<SendReq>(&claim.raw).map_err(|e| e.to_string());
    drop(claim.raw);
    let result = match &req {
        Ok(req) => attempt(app, req, sid, claim.since, &summary).await,
        Err(e) => Err(e.clone()),
    };
    let response;
    let notice = match result {
        Ok(r) => {
            let mut req = req?;
            let prior = req.prior.as_ref().filter(|_| r["alreadySent"] == true);
            let draft = app.store.sent_scheduled(sid, prior)?;
            let _ = app.handle.emit("changed", &req.account);
            if let Some(draft) = draft {
                // A draft save can have ended while this mail was on its way.
                (req.draft_id, req.draft_message_id) = draft;
                let kept = crate::after_send(app, &req, &r).await;
                response = r;
                if kept { Some(crate::DRAFT_KEPT.into()) } else if summary["uncertain"] == true { Some("Sent".into()) } else { (!undo).then(|| "Sent (scheduled)".to_string()) }
            } else {
                response = json!({ "alreadySent": true, "same": false });
                Some(crate::store::EARLIER_SENT.into())
            }
        }
        // After a POST with an unknown end, no error before the Sent check says that it can go again.
        Err(e) if e == crate::UNCONFIRMED || (claim.since.is_some() && req.as_ref().map_or(true, |r| r.prior.is_none())) => {
            let alarm = next_check(&mut summary, crate::store::elapsed_ms());
            app.store.failed_scheduled(sid, at, &summary)?;
            app.send_wake.notify_one();
            if alarm || claim.since.is_none() {
                let _ = app.handle.emit("changed", req.as_ref().ok().map(|r| &r.account));
            }
            response = json!({ "queued": true, "sid": sid, "at": at, "checking": true });
            alarm.then(|| crate::UNCONFIRMED.to_string())
        }
        Err(e) => {
            // The wait began before the POST, at the draft, a file or the sending addresses.
            let e = if crate::gmail::is_quota(&e) { crate::gmail::RATE_LIMIT.to_string() } else { e };
            let tries = summary["tries"].as_i64().unwrap_or(0) + 1;
            let (wait, held, notice) = send_retry(undo, tries, &e);
            summary["error"] = json!(e);
            summary["tries"] = json!(tries);
            summary["held"] = json!(held);
            summary["rateLimited"] = json!(e == crate::gmail::RATE_LIMIT);
            // A connection refusal or failure before submission is safe to retry.
            summary.as_object_mut().unwrap().remove("attempted");
            let due = if held { at } else { now_ms() + wait };
            app.store.failed_scheduled(sid, due, &summary)?;
            response = json!({ "queued": true, "sid": sid, "at": due, "held": held, "error": e });
            let _ = app.handle.emit("changed", req.as_ref().ok().map(|r| &r.account));
            notice
        }
    };
    if let Some(message) = notice {
        let subject = summary["subject"].as_str().unwrap_or("");
        let _ = app.handle.emit("notice", json!({ "message": format!("{message}: {subject}") }));
    }
    Ok(response)
}

pub async fn send_loop(app: Arc<App>) {
    loop {
        let now = now_ms();
        let mut wait = 15_000;
        match app.store.next_send() {
            Ok(Some((sid, at))) if at <= now => match app.store.claim_scheduled(sid, now) {
                Ok(row) => {
                    if let Some(claim) = row {
                        let app = app.clone();
                        tokio::spawn(async move {
                            if let Err(e) = send_claim(&app, sid, at, claim).await {
                                let _ = app.handle.emit("notice", json!({ "message": format!("Cannot save the send result: {e}. Restart Mailview to check Sent.") }));
                            }
                        });
                    }
                    continue;
                }
                Err(e) => eprintln!("Cannot claim send: {e}"),
            },
            Ok(Some((_, at))) => wait = wait.min(at - now),
            Ok(None) => {}
            Err(e) => eprintln!("Cannot read send queue: {e}"),
        }
        #[cfg(feature = "testkit")]
        let wait = wait.min(100);
        let _ = tokio::time::timeout(Duration::from_millis(wait as u64), app.send_wake.notified()).await;
    }
}

/// Due snoozes, every 15 seconds.
pub async fn ticker(app: Arc<App>) {
    loop {
        let now = now_ms();
        for (a, id, until, kind) in app.store.snoozes() {
            if until <= now && !app.gmail.cooling(&a) {
                wake(&app, &a, &id, &kind).await;
            }
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

/// Slowly cache older mail (metadata only) so local search reaches past the inbox.
pub async fn backfill(app: Arc<App>) {
    let max_pages: i64 = crate::config()["backfillPages"].as_i64().unwrap_or(10);
    loop {
        tokio::time::sleep(Duration::from_secs(40)).await;
        for a in accounts() {
            let a = a.email;
            if app.gmail.cooling(&a) || app.store.sync_point(&a).is_none() {
                continue;
            }
            let state = app.store.kv_get(&format!("backfill:{a}")).unwrap_or_default();
            let n: i64 = app.store.kv_get(&format!("backfill_n:{a}")).and_then(|v| v.parse().ok()).unwrap_or(0);
            if state == "done" || n >= max_pages {
                continue;
            }
            let mut q = format!("q={}", urlencoding::encode("-in:spam -in:trash"));
            if !state.is_empty() {
                q.push_str(&format!("&pageToken={state}"));
            }
            let Ok(j) = app.gmail.get_bg(&a, &format!("/threads?maxResults=100&{q}")).await else { continue };
            let listed: Vec<(String, String)> = j["threads"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|t| (t["id"].as_str().unwrap_or("").to_string(), t["historyId"].as_str().unwrap_or("").to_string()))
                .collect();
            refresh_threads(&app, &a, stale(&app, &a, &listed), true).await;
            app.store.kv_set(&format!("backfill:{a}"), j["nextPageToken"].as_str().unwrap_or("done"));
            app.store.kv_set(&format!("backfill_n:{a}"), &(n + 1).to_string());
        }
    }
}

async fn thread_json(app: &App, account: &str, id: &str) -> Res<Value> {
    check_id(id)?;
    if let Some(v) = crate::current_body(app, account, id) {
        return Ok(v);
    }
    fetch_body(app, account, id, false).await
}

// A plain dot-atom mailbox only, not a header with names, groups or comments.
fn single_address(addr: &str) -> bool {
    let Some((local, domain)) = addr.split_once('@') else { return false };
    // Mailing lists put long tokens before the @, so there is no separate limit of 64 there.
    addr.len() <= 254
        && local.split('.').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-/=_^`{|}~".contains(&b)))
        && domain.contains('.') && domain.split('.').all(|part| (1..=63).contains(&part.len())
            && !part.starts_with('-') && !part.ends_with('-') && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

struct UnsubscribeMail {
    to: String,
    subject: String,
    body: String,
}

fn mailto(raw: &str) -> Option<UnsubscribeMail> {
    let (scheme, rest) = raw.split_once(':')?;
    if !scheme.eq_ignore_ascii_case("mailto") { return None; }
    let (addr, query) = rest.split_once('?').unwrap_or((rest, ""));
    let to = urlencoding::decode(addr).ok()?;
    if !single_address(&to) { return None; }
    let mut subject = "unsubscribe".to_string();
    let mut body = "unsubscribe".to_string();
    for field in query.split('&') {
        let Some((key, value)) = field.split_once('=') else { continue };
        // Query parameters can never name recipients or add headers.
        if key.eq_ignore_ascii_case("subject") {
            subject = urlencoding::decode(value).ok()?.into_owned();
        } else if key.eq_ignore_ascii_case("body") {
            body = urlencoding::decode(value).ok()?.replace("\r\n", "\n").replace('\r', "\n");
        }
    }
    if subject.chars().count() > 500 || subject.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        || body.chars().count() > 2000 || body.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\t')) {
        return None;
    }
    Some(UnsubscribeMail { to: to.into_owned(), subject, body })
}

struct Unsubscribe {
    url: Option<reqwest::Url>,
    one_click: bool,
    email: Option<UnsubscribeMail>,
    from: String,
    review: String,
}

impl Unsubscribe {
    fn parse(header: &str, post: &str) -> Self {
        // A comma inside <...> is part of the URI, never a list separator.
        let mut items = header.split('<').skip(1).filter_map(|part| part.split_once('>').map(|(s, _)| s.trim()));
        let url = items.clone().find_map(crate::nethost::public_url);
        let email = items.find_map(mailto);
        let one_click = url.is_some() && post.trim().eq_ignore_ascii_case("List-Unsubscribe=One-Click");
        Self { url, one_click, email, from: String::new(), review: String::new() }
    }

    fn plan(&self) -> Value {
        let mut plan = Value::Null;
        if let Some(url) = &self.url {
            plan = json!({ "method": "page", "host": url.domain(), "url": url.as_str() });
        }
        if let Some(mail) = &self.email {
            let mut email = json!({ "method": "email", "from": self.from, "to": mail.to, "subject": mail.subject, "body": mail.body });
            if !plan.is_null() { email["next"] = plan; }
            plan = email;
        }
        if self.one_click {
            plan = json!({ "method": "one-click", "host": self.url.as_ref().and_then(|u| u.domain()), "next": plan });
        }
        plan["review"] = json!(self.review);
        plan
    }
}

async fn unsubscribe_options(app: &App, account: &str, id: &str) -> Res<Unsubscribe> {
    use sha2::{Digest, Sha256};
    known(account)?;
    let t = thread_json(app, account, id).await?;
    let m = t["messages"].as_array()
        .and_then(|ms| ms.iter().rev().find(|m| !m["listUnsubscribe"].as_str().unwrap_or("").is_empty()))
        .ok_or("This sender gives no unsubscribe link.")?;
    let header = m["listUnsubscribe"].as_str().unwrap_or("");
    let post = m["listUnsubscribePost"].as_str().unwrap_or("");
    let mut options = Unsubscribe::parse(header, post);
    if options.email.is_some() {
        let ids = send_as_for(app, account).await?;
        let me = ids.iter().find(|s| s.is_default).or(ids.first()).ok_or("No send-as address")?;
        options.from = me.email.clone();
    } else if options.url.is_none() {
        return Err("No usable unsubscribe link.".into());
    }
    // Bind the review to this message, including any opaque URL path and the chosen identity.
    let source = (account, id, &m["id"], &m["from"], header, post, &options.from);
    options.review = b64url(&Sha256::digest(serde_json::to_vec(&source).map_err(|e| e.to_string())?));
    Ok(options)
}

pub async fn unsubscribe_plan(app: &App, account: &str, id: &str) -> Res<Value> {
    Ok(unsubscribe_options(app, account, id).await?.plan())
}

pub async fn unsubscribe(app: &App, account: &str, id: &str, method: &str, review: &str, send_id: Option<String>) -> Res<Value> {
    let options = unsubscribe_options(app, account, id).await?;
    if options.review != review {
        return Ok(json!({ "changed": options.plan() }));
    }
    let unavailable = "This unsubscribe method is not available.";
    match method {
        "one-click" if options.one_click => {
            crate::nethost::one_click(options.url.ok_or(unavailable)?.as_str()).await?;
            Ok(json!({ "method": method }))
        }
        "page" => Ok(json!({ "method": method, "url": options.url.ok_or(unavailable)?.as_str() })),
        "email" => {
            let mail = options.email.ok_or(unavailable)?;
            let html = format!("<div style=\"white-space:pre-wrap\">{}</div>", escape_html(&mail.body));
            let req = SendReq {
                account: account.into(), from: options.from, to: mail.to, subject: mail.subject,
                cc: String::new(), bcc: String::new(), thread_id: None, in_reply_to: String::new(), references: String::new(),
                forward_attachments: vec![], remind_at: None, draft_id: None, draft_message_id: None, uploads: vec![],
                meta: json!({ "mode": "new", "text": mail.body, "html": html }), html,
                send_id: Some(send_id.ok_or("Missing send ID.")?), prior: None, replaces: vec![],
            };
            let mut answer = crate::send_or_queue(app, req, Some(5000)).await?;
            answer["method"] = json!(method);
            Ok(answer)
        }
        _ => Err(unavailable.into()),
    }
}

fn utc_stamp(ms: i64) -> String {
    let s = ms / 1000;
    let days = s.div_euclid(86400);
    let secs = s.rem_euclid(86400);
    // civil from days (Howard Hinnant)
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z", secs / 3600, secs % 3600 / 60, secs % 60)
}

/// Answer a calendar invite. First in Google Calendar (the organizer gets Google's
/// update); if the event is not in the calendar, or the account has no calendar
/// access, send an iCalendar REPLY to the organizer by mail.
pub async fn rsvp(app: &App, account: &str, thread_id: &str, message_id: &str, response: &str) -> Res<Value> {
    check_id(message_id)?;
    known(account)?;
    let partstat = match response {
        "yes" => "ACCEPTED",
        "maybe" => "TENTATIVE",
        "no" => "DECLINED",
        _ => return Err("Answer yes, maybe or no.".into()),
    };
    let t = thread_json(app, account, thread_id).await?;
    let m = t["messages"].as_array().and_then(|ms| ms.iter().find(|m| m["id"] == message_id)).ok_or("Message not found")?;
    let inv = &m["invite"];
    if inv.is_null() {
        return Err("This message has no invite.".into());
    }
    let organizer = inv["organizer"]["email"].as_str().unwrap_or("");
    if !single_address(organizer) {
        return Err("The invite needs one organizer email address.".into());
    }
    let ids = send_as_for(app, account).await?;
    let uid = inv["uid"].as_str().unwrap_or("");
    let mine: Vec<String> = ids.iter().map(|s| s.email.to_lowercase()).collect();
    let why_mail = match crate::calendar::rsvp(app, account, uid, organizer, response, &mine).await {
        Ok(Some(ev)) => {
            app.store.kv_set(&format!("rsvp:{account}:{uid}"), response);
            return Ok(json!({ "response": response, "via": "calendar", "event": ev }));
        }
        Ok(None) => "The event is not in your Google Calendar.".to_string(),
        Err(e) if e.starts_with(crate::calendar::OFF) => "Calendar is off for this account.".to_string(),
        Err(e) => e,
    };
    let attendees: Vec<String> = inv["attendees"].as_array().into_iter().flatten().filter_map(|a| a["email"].as_str().map(String::from)).collect();
    let me = ids
        .iter()
        .find(|s| attendees.contains(&s.email.to_lowercase()))
        .or_else(|| ids.iter().find(|s| s.is_default))
        .or(ids.first())
        .ok_or("No send-as address")?;
    let ics = crate::ics::reply(inv, &me.name, &me.email, partstat, &utc_stamp(now_ms()));
    let word = match partstat { "ACCEPTED" => "Accepted", "TENTATIVE" => "Tentative", _ => "Declined" };
    let summary = inv["summary"].as_str().unwrap_or("");
    let who = if me.name.is_empty() { me.email.clone() } else { me.name.clone() };
    do_send(
        app,
        &mut SendReq {
            account: account.into(),
            from: me.email.clone(),
            to: organizer.into(),
            cc: String::new(),
            bcc: String::new(),
            subject: format!("{word}: {summary}"),
            html: format!("<div>{} has {} this invitation.</div>", escape_html(&who), word.to_lowercase()),
            thread_id: Some(thread_id.into()),
            in_reply_to: m["messageId"].as_str().unwrap_or("").into(),
            references: format!("{} {}", m["references"].as_str().unwrap_or(""), m["messageId"].as_str().unwrap_or("")).trim().into(),
            forward_attachments: vec![],
            remind_at: None,
            draft_id: None,
            draft_message_id: None,
            meta: Value::Null,
            send_id: None,
            prior: None, replaces: Vec::new(),
            uploads: vec![],
        },
        Some(ics),
        None,
    )
    .await?;
    app.wake.notify_one();
    app.store.kv_set(&format!("rsvp:{account}:{uid}"), response);
    Ok(json!({ "response": response, "via": "email", "why": why_mail }))
}

pub fn rsvp_state(app: &App, account: &str, uid: &str) -> Option<String> {
    app.store.kv_get(&format!("rsvp:{account}:{uid}"))
}

/// Delete a conversation's drafts (or one draft, by its message id). Gmail deletes drafts for good,
/// so the raw messages come back to the UI for undo (restore_drafts).
pub async fn delete_drafts(app: &App, account: &str, thread_id: &str, message_id: Option<&str>) -> Res<Vec<Value>> {
    check_id(thread_id)?;
    if let Some(id) = message_id { check_id(id)?; }
    known(account)?;
    let j = app.gmail.get(account, "/drafts?maxResults=500").await?;
    let ids: Vec<String> = j["drafts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["message"]["threadId"] == thread_id && message_id.map(|m| d["message"]["id"] == m).unwrap_or(true))
        .filter_map(|d| d["id"].as_str().map(String::from))
        .collect();
    if ids.is_empty() {
        return Err("No draft found for this conversation.".into());
    }
    let mut saved = vec![];
    for id in ids {
        match take_draft(app, account, &id).await {
            Ok(draft) => saved.push(draft),
            Err(e) if saved.is_empty() => return Err(e.message),
            // Gmail deletes for good: what is gone already must get back to Undo.
            Err(e) => {
                let _ = app.handle.emit("notice", json!({ "message": format!("Could not delete every draft: {}", e.message), "account": account }));
                break;
            }
        }
    }
    crate::refresh_threads(app, account, vec![thread_id.to_string()], false).await;
    let _ = app.handle.emit("changed", account);
    Ok(saved)
}

/// Delete one draft and return what restore_drafts needs to make it again.
async fn take_draft(app: &App, account: &str, id: &str) -> Result<Value, crate::gmail::ApiError> {
    let full = app.gmail.get(account, &format!("/drafts/{id}?format=raw")).await?;
    let message = &full["message"];
    if !message["labelIds"].as_array().is_some_and(|labels| labels.iter().any(|label| label == "DRAFT"))
        || !message["raw"].as_str().is_some_and(|raw| !raw.is_empty())
    {
        return Err(crate::gmail::ApiError { status: 409, message: "Could not save the draft for Undo. It was not deleted.".into() });
    }
    match app.gmail.call(account, reqwest::Method::DELETE, &format!("/drafts/{id}"), None, false).await {
        // Gone just now: most often our own delete, whose answer was lost.
        Err(e) if e.status != 404 => return Err(e),
        _ => {}
    }
    let meta = app.store.kv_get(&format!("draft:{id}"));
    app.store.kv_del(&format!("draft:{id}"));
    Ok(json!({ "raw": full["message"]["raw"], "threadId": full["message"]["threadId"], "meta": meta }))
}

/// Our copy belongs to one version of the draft (open_draft checks it). A restored draft is a new message.
fn restored_meta(meta: &str, message_id: &Value) -> Option<String> {
    let mut m: Value = serde_json::from_str(meta).ok()?;
    m.as_object_mut()?.insert("messageId".into(), message_id.clone());
    Some(m.to_string())
}

/// Undo for delete_drafts: make the drafts again from their raw messages.
pub async fn restore_drafts(app: &App, account: &str, saved: Vec<Value>) -> Res<()> {
    known(account)?;
    for d in saved {
        let mut message = json!({ "raw": d["raw"] });
        if let Some(t) = d["threadId"].as_str() {
            check_id(t)?;
            message["threadId"] = json!(t);
        }
        let r = app.gmail.post(account, "/drafts", &json!({ "message": message })).await?;
        if let (Some(id), Some(m)) = (r["id"].as_str(), d["meta"].as_str().and_then(|m| restored_meta(m, &r["message"]["id"]))) {
            app.store.kv_set(&format!("draft:{id}"), &m);
        }
        if let Some(t) = r["message"]["threadId"].as_str() {
            crate::refresh_threads(app, account, vec![t.to_string()], false).await;
        }
    }
    let _ = app.handle.emit("changed", account);
    Ok(())
}

/// The files in a Gmail message (a draft), as refs the composer and the send can use.
/// Inline images count too: the composer cannot show them in the text, so they go as files
/// instead of being lost.
pub fn files_of(msg: &Value) -> Vec<crate::FwdAtt> {
    fn walk(p: &Value, id: &str, out: &mut Vec<crate::FwdAtt>) {
        let name = p["filename"].as_str().unwrap_or("");
        if let (false, Some(att)) = (name.is_empty(), p["body"]["attachmentId"].as_str()) {
            let cid = header(&p["headers"], "Content-ID").trim_matches(|c| c == '<' || c == '>').to_string();
            let inline = !cid.is_empty() && header(&p["headers"], "Content-Disposition").to_ascii_lowercase().contains("inline");
            out.push(crate::FwdAtt {
                message_id: id.into(),
                id: att.into(),
                filename: name.into(),
                mime_type: p["mimeType"].as_str().unwrap_or("application/octet-stream").into(),
                content_id: inline.then_some(cid),
            });
        }
        for c in p["parts"].as_array().into_iter().flatten() {
            walk(c, id, out);
        }
    }
    let mut out = vec![];
    walk(&msg["payload"], msg["id"].as_str().unwrap_or(""), &mut out);
    out
}

/// Which files of a draft the composer shows as kept files: all of them, except the ones that are
/// new uploads Mailview keeps itself (same name, counted). If the draft has no files (Mailview left
/// them out of a big draft), the saved refs are used.
pub fn kept_files(in_draft: Vec<crate::FwdAtt>, uploads: &Value, saved: &Value) -> Vec<crate::FwdAtt> {
    if in_draft.is_empty() {
        return serde_json::from_value(saved.clone()).unwrap_or_default();
    }
    let mut up: Vec<String> = uploads.as_array().into_iter().flatten().filter_map(|u| u["filename"].as_str().map(String::from)).collect();
    // Uploads are after the kept files in the draft, so look from the end.
    let mut kept: Vec<_> = in_draft
        .into_iter()
        .rev()
        // A picture in the text is never one of our uploads.
        .filter(|f| match up.iter().position(|n| f.content_id.is_none() && *n == f.filename) {
            Some(i) => {
                up.remove(i);
                false
            }
            None => true,
        })
        .collect();
    kept.reverse();
    kept
}

/// After a save, the draft is a new Gmail message: point each kept file at its copy in it.
pub fn remap_files(old: &[crate::FwdAtt], now: &[crate::FwdAtt]) -> Vec<crate::FwdAtt> {
    let mut free: Vec<&crate::FwdAtt> = now.iter().collect();
    old.iter()
        // Many pictures have the same name (image.png): the content ID decides, then a file of the same kind.
        .map(|a| match free
            .iter()
            .position(|f| a.content_id.is_some() && f.content_id == a.content_id)
            .or_else(|| free.iter().position(|f| f.filename == a.filename && f.content_id.is_some() == a.content_id.is_some()))
            .or_else(|| free.iter().position(|f| f.filename == a.filename))
        {
            // Keep our inline mark: the quoted text still shows the image with that cid.
            Some(i) => crate::FwdAtt { content_id: a.content_id.clone(), ..free.remove(i).clone() },
            None => a.clone(),
        })
        .collect()
}

/// Has the message an HTML text part? `thread_full` also makes HTML from plain text.
fn has_html(p: &Value) -> bool {
    (p["mimeType"] == "text/html" && p["filename"].as_str().unwrap_or("").is_empty()) || p["parts"].as_array().into_iter().flatten().any(has_html)
}

/// The thread's Gmail draft, ready for the composer.
pub async fn open_draft(app: &App, account: &str, thread_id: &str) -> Res<Value> {
    check_id(thread_id)?;
    known(account)?;
    let mut page = String::from("/drafts?maxResults=500");
    let id = loop {
        let j = app.gmail.get(account, &page).await?;
        if let Some(d) = j["drafts"].as_array().and_then(|l| l.iter().find(|d| d["message"]["threadId"] == thread_id)) {
            break d["id"].as_str().ok_or("Missing draft id.")?.to_owned();
        }
        let token = j["nextPageToken"].as_str().ok_or("No draft found for this conversation.")?;
        page = format!("/drafts?maxResults=500&pageToken={}", urlencoding::encode(token));
    };
    let full = app.gmail.get(account, &format!("/drafts/{id}?format=full")).await?;
    let msg = &full["message"];
    let h = &msg["payload"]["headers"];
    // Our copy (plain text, composer HTML, mode) belongs to one version of the draft. If the draft
    // changed somewhere else (Gmail on the web or phone), use the draft itself.
    let mut ours = app.store.kv_get(&format!("draft:{id}"))
        .and_then(|v| serde_json::from_str::<Value>(&v).ok())
        .filter(|o| o["messageId"].is_null() || o["messageId"] == msg["id"]);
    // Old agent drafts kept paths. Use their Gmail copies, never today's disk contents.
    if let Some(uploads) = ours.as_mut().and_then(|o| o["uploads"].as_array_mut()) {
        uploads.retain(|u| u["path"].is_null());
    }
    let (text, draft_html) = match &ours {
        Some(o) => (o["text"].as_str().unwrap_or("").to_string(), Value::Null),
        None => {
            let t = crate::mail::thread_full(account, &json!({ "messages": [msg] }));
            (t["messages"][0]["text"].as_str().unwrap_or("").to_string(), if has_html(&msg["payload"]) { t["messages"][0]["html"].clone() } else { Value::Null })
        }
    };
    let saved = ours.as_ref().unwrap_or(&Value::Null);
    let mut atts = kept_files(files_of(msg), &saved["uploads"], &saved["atts"]);
    // A file that a save could not get is only in our list. Show it: the mail must not go without it.
    let mut listed: Vec<crate::FwdAtt> = serde_json::from_value(saved["atts"].clone()).unwrap_or_default();
    listed.sort_by_key(|a| msg["id"] != a.message_id);
    let mut lost = remap_files(&listed, &atts);
    lost.retain(|a| !atts.iter().any(|f| (&f.message_id, &f.id) == (&a.message_id, &a.id)));
    atts.append(&mut lost);
    let mut draft = json!({
        "draftId": id, "draftMessageId": msg["id"], "account": account, "threadId": msg["threadId"],
        "agent": ours.as_ref().and_then(|o| o.get("agent")),
        "from": header(h, "From"), "to": header(h, "To"), "cc": header(h, "Cc"), "bcc": header(h, "Bcc"),
        "subject": header(h, "Subject"), "text": text,
        "mode": ours.as_ref().and_then(|o| o["mode"].as_str().map(String::from)).unwrap_or_else(|| "draft".into()),
        "remind": ours.as_ref().and_then(|o| o.get("remind")),
        // A reply draft made elsewhere gets the reply signature if it has none.
        "isReply": !header(h, "In-Reply-To").is_empty(),
        "html": saved["html"],
        "quoteId": ours.as_ref().and_then(|o| o.get("quoteId")),
        // The quoted mail of a draft made elsewhere: the composer keeps it out of the text and below the signature.
        "tail": ours.as_ref().and_then(|o| o.get("tail")),
        "draftHtml": draft_html,
        "fullHtml": ours.as_ref().and_then(|o| o.get("fullHtml")),
        // The files in the draft itself, so a draft made elsewhere (gog, Gmail) keeps them.
        "atts": atts,
    });
    draft["uploads"] = ours.as_mut().and_then(|o| o.get_mut("uploads")).map(Value::take).unwrap_or_default();
    Ok(draft)
}

/// Names the composer that wrote this version of a draft. Not the send ID header: a draft is no proof of a send.
pub const COMPOSER: &str = "X-Mailview-Composer";

/// Did the composer of this mail write (or open) this version of the draft?
/// The header covers a save whose answer was lost.
pub fn own_version(app: &App, req: &SendReq, message: &Value) -> bool {
    let known = req.draft_message_id.clone().or_else(|| {
        let saved = app.store.kv_get(&format!("draft:{}", req.draft_id.as_deref()?))?;
        serde_json::from_str::<Value>(&saved).ok()?["messageId"].as_str().map(String::from)
    });
    let composer = req.send_id.as_deref().or(req.meta["sendId"].as_str());
    known.is_some_and(|id| message["id"] == id) || composer.is_some_and(|id| header(&message["payload"]["headers"], COMPOSER) == id)
}

/// Autosave from the composer: create the Gmail draft, or replace its content.
/// Files go into the Gmail draft while the message stays small; our copy keeps them in all cases.
pub async fn save_draft(app: &App, mut req: SendReq) -> Res<Value> {
    req.check_ids()?;
    known(&req.account)?;
    req.send_id = None;
    if let Some(id) = req.meta["sendId"].as_str() { crate::validate_send_id(id)?; }
    let mut copied = false;
    if let Some(id) = req.draft_id.clone().filter(|d| !d.is_empty()) {
        let now = match app.gmail.get(&req.account, &format!("/drafts/{id}?format=metadata")).await {
            Ok(d) => d,
            Err(e) if e.status == 404 => return Err(crate::DRAFT_GONE.into()),
            Err(e) => return Err(e.message),
        };
        copied = !own_version(app, &req, &now["message"]);
        if copied {
            req.draft_id = None;
            // Two drafts in one conversation hide each other in the list. Only a reply must stay there.
            if req.in_reply_to.is_empty() { req.thread_id = None; }
        }
    }
    // Send does not wait for a save, so the mail can enter the queue before this ends.
    let unsent = req.meta["sendId"].as_str().is_some_and(|id| app.store.send_status(id).is_ok_and(|s| s["state"] == "unknown" || s["state"] == "taken"));
    let (mut raw, lost) = crate::draft_raw(app, &req, None, true).await?;
    if raw.len() > 3_000_000 {
        raw = crate::build_raw(app, &req, None, false).await?;
    }
    let mut message = json!({ "raw": b64url(raw.as_bytes()) });
    if let Some(t) = &req.thread_id {
        message["threadId"] = json!(t);
    }
    let r = match req.draft_id.as_deref().filter(|d| !d.is_empty()) {
        Some(id) => match app.gmail.call(&req.account, reqwest::Method::PUT, &format!("/drafts/{id}"), Some(&json!({ "id": id, "message": message })), false).await {
            Ok(r) => r,
            Err(e) if e.status == 404 => return Err(crate::DRAFT_GONE.into()),
            Err(e) => return Err(e.message),
        },
        None => app.gmail.post(&req.account, "/drafts", &json!({ "message": message })).await?,
    };
    let id = r["id"].as_str().unwrap_or("").to_string();
    if let Some(old) = req.draft_id.as_deref().filter(|d| !d.is_empty() && *d != id) {
        app.store.kv_del(&format!("draft:{old}"));
    }
    // Kept files now live in the new draft message; the old refs stop working.
    let mut atts = req.forward_attachments.clone();
    if !atts.is_empty() {
        if let Some(mid) = r["message"]["id"].as_str() {
            if let Ok(m) = app.gmail.get(&req.account, &format!("/messages/{mid}?format=full")).await {
                // A file that is not in it keeps its old ref: an upload can have the same name.
                let here: Vec<usize> = (0..atts.len()).filter(|i| !lost.contains(i)).collect();
                let old: Vec<_> = here.iter().map(|&i| atts[i].clone()).collect();
                for (i, now) in here.into_iter().zip(remap_files(&old, &files_of(&m))) { atts[i] = now; }
            }
        }
    }
    let print = req.fingerprint();
    let mut meta = if req.meta.is_object() { req.meta.clone() } else { json!({}) };
    // The send belongs to this composer, not to the draft: one opened again is a new mail.
    let fields = meta.as_object_mut().unwrap();
    let send_id = fields.remove("sendId").and_then(|v| v.as_str().map(String::from));
    fields.remove("replaces");
    // But Gmail may have a first copy already. Then only this send may use the draft.
    let unsure = fields.remove("prior").is_some_and(|p| !p.is_null());
    meta["messageId"] = r["message"]["id"].clone();
    if meta["quoteId"].is_string() {
        meta["fullHtml"] = Value::String(req.html);
    }
    meta["uploads"] = json!(req.uploads);
    meta["atts"] = json!(atts);
    app.store.kv_set(&format!("draft:{id}"), &meta.to_string());
    if let (Some(send_id), Some(version)) = (send_id, meta["messageId"].as_str()) {
        if unsure { app.store.reserve_draft(&req.account, &id, &send_id)?; }
        let saved = crate::store::SavedDraft { id: &id, version, moved: &req.forward_attachments, atts: &atts };
        if app.store.adopt_draft(&send_id, &req.account, saved, unsent, &print)? {
            crate::drop_sent_draft(app, &req.account, &id, Some(version)).await;
        }
    }
    let thread = r["message"]["threadId"].as_str().unwrap_or("").to_string();
    if !thread.is_empty() {
        refresh_threads(app, &req.account, vec![thread.clone()], false).await;
        let _ = app.handle.emit("changed", &req.account);
    }
    Ok(json!({ "draftId": id, "draftMessageId": meta["messageId"], "threadId": thread, "atts": atts, "copied": copied }))
}

/// Discard in the composer: delete that one draft. Returns it for undo, or nothing if it was already gone.
pub async fn delete_draft(app: &App, account: &str, draft_id: &str) -> Res<Vec<Value>> {
    check_id(draft_id)?;
    known(account)?;
    let saved = match take_draft(app, account, draft_id).await {
        Ok(d) => d,
        Err(e) if e.status == 404 => {
            app.store.kv_del(&format!("draft:{draft_id}"));
            return Ok(vec![]);
        }
        Err(e) => return Err(e.message),
    };
    if let Some(t) = saved["threadId"].as_str() {
        refresh_threads(app, account, vec![t.to_string()], false).await;
        let _ = app.handle.emit("changed", account);
    }
    Ok(vec![saved])
}

/// Save a proposal, not an update. Its review details belong to the local draft, not MIME.
pub async fn create_draft(app: &App, account: &str, args: &Value, agent: &str) -> Res<Value> {
    use base64::Engine;
    use std::collections::BTreeSet;
    known(account)?;
    let s = |k: &str| args[k].as_str().unwrap_or("").to_string();
    let reply_to = s("reply_to_thread_id");
    if args.get("reply_to_thread_id").is_some() { check_id(&reply_to)?; }
    if !args["body"].is_string() || args.get("draft_id").is_some() || args.get("draftId").is_some() {
        return Err("Give a plain-text body. Agents can only create new drafts.".into());
    }
    let reason = s("reason");
    if args.get("reason").is_some() && (!args["reason"].is_string() || reason.trim().is_empty()
        || reason.chars().count() > 200 || reason.chars().any(crate::mcp::invisible)) {
        return Err("Give one plain sentence for reason, up to 200 characters.".into());
    }
    let mut participants = BTreeSet::new();
    let mut reply = Value::Null;
    let mut quote_id = Value::Null;
    let ids = send_as_for(app, account).await?;
    let text = s("body").trim_end().to_string();
    let (mut to, mut cc, mut subject) = (s("to"), s("cc"), s("subject"));
    let (mut in_reply_to, mut references, mut quote, mut mode) = (String::new(), String::new(), String::new(), "new".to_string());
    let mut quoted_images: Vec<crate::FwdAtt> = vec![];
    // This is a new proposal, not a recovery save of a draft with a removed alias.
    let requested_from = s("from");
    let mut from = crate::sender_for(&ids, account, &requested_from, false)?;
    // Serialize agent reply creation across socket connections. Recheck Gmail, not a
    // cached conversation from before the previous draft was saved.
    static REPLIES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _reply_guard = if reply_to.is_empty() { None } else { Some(REPLIES.lock().await) };
    if !reply_to.is_empty() {
        let t = fetch_body(app, account, &reply_to, false).await?;
        let messages = t["messages"].as_array().ok_or("Empty thread")?;
        for message in messages {
            if message["labelIds"].as_array().is_some_and(|labels| labels.iter().any(|l| l == "DRAFT")) {
                return Err("An earlier draft exists in this conversation. Review it in Drafts first.".into());
            }
            for field in ["from", "to", "cc"] {
                participants.extend(crate::mail::addresses(message[field].as_str().unwrap_or("")).into_iter().map(|(_, e)| e.to_lowercase()));
            }
        }
        let m = messages.last().ok_or("Empty thread")?;
        reply = json!({ "from": crate::mcp::plain(m["from"].as_str().unwrap_or(""), 320), "date": m["date"] });
        quote_id = m["id"].clone();
        let mine: Vec<String> = ids.iter().map(|x| x.email.to_lowercase()).collect();
        let addr = |h: &str| crate::mail::addresses(h).into_iter().map(|(n, e)| (n, e.to_lowercase())).collect::<Vec<_>>();
        let seen: Vec<String> = addr(m["to"].as_str().unwrap_or("")).into_iter().chain(addr(m["cc"].as_str().unwrap_or(""))).map(|x| x.1).collect();
        if let Some(f) = ids.iter().find(|x| seen.contains(&x.email.to_lowercase())) {
            if requested_from.is_empty() {
                from = f;
            }
        }
        let fmt = |l: Vec<(String, String)>| l.into_iter().map(|(n, e)| if n.is_empty() { e } else { format!("{n} <{e}>") }).collect::<Vec<_>>().join(", ");
        let sender = addr(m["from"].as_str().unwrap_or(""));
        let from_me = sender.first().map(|x| mine.contains(&x.1)).unwrap_or(false);
        if to.is_empty() {
            to = if from_me {
                m["to"].as_str().unwrap_or("").to_string()
            } else if !m["replyTo"].as_str().unwrap_or("").is_empty() {
                m["replyTo"].as_str().unwrap_or("").to_string()
            } else {
                m["from"].as_str().unwrap_or("").to_string()
            };
        }
        if cc.is_empty() && args["reply_all"].as_bool().unwrap_or(false) {
            let skip: Vec<String> = mine.iter().cloned().chain(addr(&to).into_iter().map(|x| x.1)).collect();
            let rest: Vec<(String, String)> = addr(m["to"].as_str().unwrap_or("")).into_iter().chain(addr(m["cc"].as_str().unwrap_or(""))).filter(|x| !skip.contains(&x.1)).collect();
            cc = fmt(rest);
        }
        let first_subject = t["messages"][0]["subject"].as_str().unwrap_or("").to_string();
        if subject.is_empty() {
            subject = if first_subject.to_lowercase().starts_with("re:") { first_subject } else { format!("Re: {first_subject}") };
        }
        in_reply_to = m["messageId"].as_str().unwrap_or("").into();
        references = format!("{} {}", m["references"].as_str().unwrap_or(""), in_reply_to).trim().into();
        quote = format!(
            "<br><div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">{} wrote:<br></div><blockquote class=\"gmail_quote\" style=\"margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex\">{}</blockquote></div>",
            escape_html(m["from"].as_str().unwrap_or("")),
            m["html"].as_str().unwrap_or("")
        );
        mode = if args["reply_all"].as_bool().unwrap_or(false) { "replyAll".into() } else { "reply".into() };
        // Inline images the quoted message shows: they go with the quote.
        let qhtml = m["html"].as_str().unwrap_or("");
        quoted_images = m["inline"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| {
                let cid = a["contentId"].as_str().filter(|c| !c.is_empty() && qhtml.contains(&format!("cid:{c}")))?;
                Some(crate::FwdAtt {
                    message_id: m["id"].as_str().unwrap_or("").into(),
                    id: a["id"].as_str().unwrap_or("").into(),
                    filename: a["filename"].as_str().unwrap_or("").into(),
                    mime_type: a["mimeType"].as_str().unwrap_or("").into(),
                    content_id: Some(cid.into()),
                })
            })
            .collect();
    }
    if to.trim().is_empty() {
        return Err("Give a recipient (to) or a thread to reply to.".into());
    }
    let bcc = s("bcc");
    let mut recipients = BTreeSet::new();
    for line in [&to, &cc, &bcc] {
        if line.chars().any(crate::mcp::invisible) {
            return Err("Use one line per recipient field.".into());
        }
        // The composer and Gmail must see the same recipients we warned about.
        let mut quoted = false;
        let mut closed = false;
        for ch in line.chars() {
            match ch {
                '"' if !closed => quoted = !quoted,
                ',' if !quoted => closed = false,
                '>' => closed = true,
                _ if closed && !ch.is_whitespace() => return Err("Separate recipients with a comma.".into()),
                _ => {}
            }
        }
        if quoted { return Err("Check the quotes around recipient names.".into()); }
        for (name, email) in crate::mail::addresses(line) {
            if name.contains(['<', '>']) { return Err("Check the recipient names.".into()); }
            let valid = email.split_once('@').is_some_and(|(user, domain)| !user.is_empty() && !domain.is_empty() && !domain.contains('@'));
            if !valid || email.contains(char::is_whitespace) || email.contains(['<', '>', ',', ';']) {
                return Err("Check the recipient addresses.".into());
            }
            recipients.insert(email.to_lowercase());
        }
    }
    if recipients.is_empty() { return Err("Give a recipient.".into()); }
    let unknown: Vec<_> = recipients.iter().filter(|e| !app.store.known_sent(e)).collect();
    let outside: Vec<_> = recipients.difference(&participants).filter(|_| !reply_to.is_empty()).collect();
    let (mut attachments, files) = crate::extras::path_uploads(&args["attachments"])?;
    let uploads: Vec<Value> = attachments.iter().map(|a| json!({
        "filename": a.filename, "mimeType": a.mime_type, "size": a.data.len(),
        "data": base64::engine::general_purpose::STANDARD.encode(&a.data)
    })).collect();
    let review = json!({ "name": agent, "at": now_ms(), "reason": reason.trim(), "reply": reply,
        "unknown": unknown, "outside": outside, "files": files });
    let sig = if mode == "new" { &from.signature } else { &from.reply_signature };
    let html = format!(
        "<div dir=\"ltr\">{}</div>{}{}",
        escape_html(&text).replace('\n', "<br>"),
        if sig.is_empty() { String::new() } else { format!("<br><div dir=\"ltr\" class=\"gmail_signature\">{sig}</div>") },
        quote
    );
    let raw = crate::mime::build(&crate::mime::Outgoing {
        from: crate::mime::from_header(&from.name, &from.email),
        to: &to,
        cc: &cc,
        bcc: &bcc,
        subject: &subject,
        html: &html,
        in_reply_to: &in_reply_to,
        references: &references,
        attachments: {
            for a in quoted_images {
                let j = app.gmail.get(account, &format!("/messages/{}/attachments/{}", a.message_id, a.id)).await?;
                attachments.push(crate::mime::Attachment { filename: a.filename, mime_type: a.mime_type, data: b64url_decode(j["data"].as_str().unwrap_or("")), content_id: a.content_id });
            }
            attachments
        },
        calendar: None,
    });
    let mut message = json!({ "raw": b64url(raw.as_bytes()) });
    if !reply_to.is_empty() {
        message["threadId"] = json!(reply_to);
    }
    let r = app.gmail.post(account, "/drafts", &json!({ "message": message })).await?;
    let draft_id = r["id"].as_str().unwrap_or("").to_string();
    let mut payload = json!({ "account": account, "messageId": r["message"]["id"], "text": text, "mode": mode,
        "quoteId": quote_id, "agent": review });
    payload["uploads"] = Value::Array(uploads);
    if !quote_id.is_null() { payload["fullHtml"] = Value::String(html); }
    app.store.kv_set(&format!("draft:{draft_id}"), &payload.to_string());
    let _ = app.handle.emit("changed", account);
    if app.handle.desktop().is_err() {
        return Ok(json!({ "draftId": draft_id, "threadId": r["message"]["threadId"], "saved": true, "openedInMailview": false }));
    }
    payload["draftId"] = json!(draft_id);
    payload["threadId"] = r["message"]["threadId"].clone();
    payload["from"] = json!(from.email);
    payload["to"] = Value::String(to);
    payload["cc"] = Value::String(cc);
    payload["bcc"] = Value::String(bcc);
    payload["subject"] = Value::String(subject);
    let _ = app.handle.emit("open-draft", &payload);
    Ok(json!({ "draftId": draft_id, "threadId": r["message"]["threadId"], "saved": true }))
}

/// Base64url bytes of one attachment, for the in-app viewer.
pub async fn attachment_data(app: &App, account: &str, message_id: &str, id: &str) -> Res<String> {
    known(account)?;
    // Cache on the sync host, then Gmail. The remote page and a paired Mac both come through here.
    let bytes = crate::attcache::bytes(app, account, message_id, id).await?;
    use base64::Engine;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Gmail search, for MCP and the UI when the local cache has nothing.
pub async fn remote_search(app: &Arc<App>, account: &str, q: &str) -> Res<Vec<crate::mail::ThreadRow>> {
    let accts = crate::account_list(account)?;
    let mut out = vec![];
    for a in accts {
        let (listed, _) = list_ids(app, &a, &format!("q={}", urlencoding::encode(q)), 1, false).await?;
        refresh_threads(app, &a, stale(app, &a, &listed), false).await;
        out.extend(listed.iter().filter_map(|(id, _)| app.store.get(&a, id)));
    }
    out.sort_by(|a, b| b.date.cmp(&a.date));
    Ok(out)
}

#[cfg(test)]
mod unsubscribe_tests {
    use super::*;

    #[test]
    fn changed_alias_holds_delivery_for_review() {
        let account = "me@example.org";
        let ids = [crate::SendAs { email: account.into(), account: account.into(), name: String::new(), is_default: true,
            signature: String::new(), reply_signature: String::new() }];
        let err = crate::sender_for(&ids, account, "old@example.org", false).err().unwrap();
        assert!(err.contains("old@example.org") && err.contains(account));
        assert!(send_retry(false, 1, &err).1);
        assert!(send_retry(true, 1, &err).1);
        assert_eq!(crate::sender_for(&ids, account, "", false).unwrap().email, account);
        assert_eq!(crate::sender_for(&ids, account, "ME@example.org", false).unwrap().email, account);
        assert_eq!(crate::sender_for(&ids, account, "old@example.org", true).unwrap().email, account);
    }

    #[test]
    fn one_plain_recipient_only() {
        for bad in ["a@example.org,b@example.org", "a@example.org;b@example.org", "a@example.org%3Bb@example.org",
            "a@example.org%0d%0aBcc:b@example.org", "Name%20%3Ca@example.org%3E", "a@@example.org", "@example.org",
            "a..b@example.org", "a@example..org", "a@example.org%3Fcc=x", "a@example.org?subject=X%0aBcc:other"] {
            assert!(mailto(&format!("mailto:{bad}")).is_none(), "{bad}");
        }
        let attack = Unsubscribe::parse("<mailto:boss%40example.com%2Chr%40example.com?subject=I%20resign&body=Effective%20today>", "");
        assert!(attack.email.is_none());
        assert!(!single_address("one@example.org, two@example.org"));
        assert!(!single_address("Name <two@example.org>"));
        let mail = mailto("MAILTO:leave+abc%40example.org?to=x&cc=y&bcc=z&subject=Stop%20now&body=One%0D%0ATwo%3C").unwrap();
        assert_eq!((mail.to.as_str(), mail.subject.as_str(), mail.body.as_str()), ("leave+abc@example.org", "Stop now", "One\nTwo<"));
        for (field, limit) in [("subject", 500), ("body", 2000)] {
            let raw = format!("mailto:list@example.org?{field}={}", "é".repeat(limit));
            assert!(mailto(&raw).is_some());
            assert!(mailto(&(raw + "x")).is_none());
        }
    }

    #[test]
    fn only_explicit_one_click_and_separate_alternatives() {
        let header = "<https://localhost/>, <https://example.org/one,two>, <https://example.com/>, <mailto:a@example.org,b@example.org>, <MAILTO:leave@example.com>";
        let mut list = Unsubscribe::parse(header, "List-Unsubscribe=One-Click");
        list.from = "me@example.org".into();
        let plan = list.plan();
        assert_eq!(plan["method"], "one-click");
        assert_eq!(plan["host"], "example.org");
        assert_eq!(plan["next"]["to"], "leave@example.com");
        assert_eq!(plan["next"]["from"], "me@example.org");
        assert_eq!(plan["next"]["next"]["url"], "https://example.org/one,two");
        for post in ["", "Not-One-Click"] {
            assert_eq!(Unsubscribe::parse(header, post).plan()["method"], "email");
        }
    }
}

#[cfg(test)]
mod file_tests {
    use super::*;
    use crate::FwdAtt;

    fn f(m: &str, id: &str, name: &str) -> FwdAtt {
        FwdAtt { message_id: m.into(), id: id.into(), filename: name.into(), mime_type: "application/pdf".into(), content_id: None }
    }
    // A draft made by gog: text plus two PDFs.
    fn gog_draft() -> Value {
        json!({ "id": "m1", "payload": { "mimeType": "multipart/mixed", "headers": [], "parts": [
            { "mimeType": "text/plain", "filename": "", "body": { "data": "SGk" } },
            { "mimeType": "application/pdf", "filename": "a.pdf", "headers": [{ "name": "Content-Disposition", "value": "attachment" }], "body": { "attachmentId": "x1", "size": 220000 } },
            { "mimeType": "application/pdf", "filename": "b.pdf", "headers": [{ "name": "Content-Disposition", "value": "attachment" }], "body": { "attachmentId": "x2", "size": 220000 } },
        ] } })
    }

    #[test]
    fn inline_image_in_a_gmail_draft_is_kept_as_a_file() {
        let d = json!({ "id": "m9", "payload": { "mimeType": "multipart/related", "parts": [
            { "mimeType": "multipart/alternative", "filename": "", "parts": [{ "mimeType": "text/html", "filename": "", "body": { "data": "PGltZz4" } }] },
            { "mimeType": "image/png", "filename": "image.png", "headers": [{ "name": "Content-Disposition", "value": "inline" }, { "name": "Content-ID", "value": "<ii_1>" }], "body": { "attachmentId": "p1", "size": 900 } },
        ] } });
        let got = files_of(&d);
        assert_eq!(got.len(), 1);
        assert_eq!((got[0].message_id.as_str(), got[0].id.as_str(), got[0].filename.as_str()), ("m9", "p1", "image.png"));
        assert_eq!(got[0].content_id.as_deref(), Some("ii_1"));
        let moved = remap_files(&got, &[f("m10", "p2", "image.png")]);
        assert_eq!((moved[0].message_id.as_str(), moved[0].content_id.as_deref()), ("m10", Some("ii_1")));
    }

    #[test]
    fn draft_from_elsewhere_keeps_its_files() {
        let kept = kept_files(files_of(&gog_draft()), &Value::Null, &Value::Null);
        let names: Vec<_> = kept.iter().map(|a| (a.message_id.as_str(), a.id.as_str(), a.filename.as_str())).collect();
        assert_eq!(names, vec![("m1", "x1", "a.pdf"), ("m1", "x2", "b.pdf")]);
    }

    #[test]
    fn uploads_are_not_shown_twice() {
        let kept = kept_files(files_of(&gog_draft()), &json!([{ "filename": "b.pdf" }]), &Value::Null);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].filename, "a.pdf");
    }

    #[test]
    fn big_draft_without_files_uses_saved_refs() {
        let saved = json!([{ "messageId": "orig", "id": "y", "filename": "c.pdf", "mimeType": "application/pdf" }]);
        let kept = kept_files(vec![], &Value::Null, &saved);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].message_id, "orig");
    }

    #[test]
    fn save_moves_refs_to_the_new_draft_message() {
        let old = vec![f("m1", "x1", "a.pdf"), f("m1", "x2", "b.pdf"), f("fw", "z", "gone.pdf")];
        let now = vec![f("m2", "n2", "b.pdf"), f("m2", "n1", "a.pdf")];
        let r = remap_files(&old, &now);
        assert_eq!((r[0].message_id.as_str(), r[0].id.as_str()), ("m2", "n1"));
        assert_eq!((r[1].message_id.as_str(), r[1].id.as_str()), ("m2", "n2"));
        assert_eq!(r[2].message_id, "fw");
    }

    #[test]
    fn same_name_picture_and_file_are_not_swapped() {
        let pic = |m: &str, id: &str| FwdAtt { content_id: Some("ii_1".into()), ..f(m, id, "image.png") };
        let r = remap_files(&[f("m1", "file", "image.png"), pic("m1", "pic")], &[pic("m2", "pic2"), f("m2", "file2", "image.png")]);
        assert_eq!((r[0].id.as_str(), r[1].id.as_str()), ("file2", "pic2"));
        let kept = kept_files(vec![pic("m2", "pic2"), f("m2", "file2", "image.png")], &json!([{ "filename": "image.png" }]), &Value::Null);
        assert_eq!(kept.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), vec!["pic2"]);
    }

    #[test]
    fn a_restored_draft_keeps_our_copy_under_its_new_message_id() {
        let m = restored_meta(r#"{"messageId":"old","remind":"3","sendId":"<a@example.org>"}"#, &json!("new")).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&m).unwrap(), json!({ "messageId": "new", "remind": "3", "sendId": "<a@example.org>" }));
        assert!(restored_meta("[]", &json!("new")).is_none());
    }

    #[test]
    fn plain_draft_has_no_html() {
        assert!(!has_html(&gog_draft()["payload"]));
        assert!(has_html(&json!({ "mimeType": "multipart/mixed", "parts": [{ "mimeType": "multipart/alternative", "parts": [{ "mimeType": "text/html", "filename": "" }] }] })));
    }

    #[test]
    fn edited_draft_is_sent_with_its_files() {
        // Open (refs into the draft), save (refs move), then the send message carries both files.
        let opened = kept_files(files_of(&gog_draft()), &Value::Null, &Value::Null);
        let saved = remap_files(&opened, &[f("m2", "n1", "a.pdf"), f("m2", "n2", "b.pdf")]);
        let raw = crate::mime::build(&crate::mime::Outgoing {
            from: "Me <me@example.com>".into(), to: "you@example.com", cc: "", bcc: "", subject: "Re: files",
            html: "<div>Edited line</div>", in_reply_to: "", references: "",
            attachments: saved.iter().map(|a| crate::mime::Attachment { filename: a.filename.clone(), mime_type: a.mime_type.clone(), data: vec![1, 2, 3], content_id: a.content_id.clone() }).collect(),
            calendar: None,
        });
        assert!(raw.contains("multipart/mixed"));
        assert!(raw.contains("a.pdf") && raw.contains("b.pdf"));
    }

    #[test]
    fn scheduled_send_retries_then_holds() {
        assert!(send_retry(true, 1, "Invalid address").1);
        assert!(!send_retry(true, 1, "Network: offline").1);
        assert!(!send_retry(false, 1, "Invalid address").1);
        assert_eq!(retry_plan(true, 1, "x").0, 60_000);
        assert!(retry_plan(true, 50, "x").2.is_none(), "offline: one notice only");
        assert!(!retry_plan(true, 500, "x").1, "offline never holds");
        assert_eq!(retry_plan(false, 1, "400").0, 300_000);
        assert!(retry_plan(false, 2, "400").2.is_none());
        let (_, held, msg) = retry_plan(false, 6, "400");
        assert!(held && msg.unwrap().contains("Send later"));
    }

    #[test]
    fn message_id_and_passing_failures() {
        let id = crate::new_message_id("work@example.com");
        assert!(id.starts_with("<mv.") && id.ends_with("@example.com>"));
        assert_ne!(id, crate::new_message_id("work@example.com"));
        assert!(crate::new_message_id("odd").ends_with("@mailview.local>") || crate::new_message_id("odd").ends_with("@odd>"));
        assert!(crate::extras::is_offline("Gmail (work@example.com): 503 Backend Error"));
        assert!(!crate::extras::is_offline("Gmail (work@example.com): 400 Invalid To header"));
        assert!(crate::extras::is_offline("Network: timed out"));
    }
}
