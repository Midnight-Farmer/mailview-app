//! Google Chat: the spaces and direct messages of each account, the newest message
//! of each, and unread state. A reply is sent only when the user presses Send in
//! the conversation view; Claude (MCP) and background tasks never send.
//! An account without the chat scopes keeps working for mail; chat calls then
//! return an error that starts with `chat-off:` so the UI can ask for a new sign-in.
//!
//! Cost: one spaces.list call per account per minute. The newest message and the
//! read state are fetched again only for spaces whose lastActiveTime changed.

use crate::calendar::{parse_rfc3339, project_number};
use crate::gmail::Res;
use crate::{accounts, known, slack, App};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;

const CHAT: &str = "https://chat.googleapis.com/v1";
const PEOPLE: &str = "https://people.googleapis.com/v1";
pub const OFF: &str = "chat-off";
pub const SCOPES: &[&str] = &[
    "https://www.googleapis.com/auth/chat.spaces.readonly",
    "https://www.googleapis.com/auth/chat.messages.readonly",
    "https://www.googleapis.com/auth/chat.memberships.readonly",
    "https://www.googleapis.com/auth/chat.users.readstate",
    "https://www.googleapis.com/auth/directory.readonly",
    SEND_SCOPE,
    "https://www.googleapis.com/auth/chat.spaces.create",
];
pub const SEND_SCOPE: &str = "https://www.googleapis.com/auth/chat.messages.create";
/// Start of the error that means "signed in to chat, but without send access".
pub const SEND_OFF: &str = "chat-send-off";

/// The chat scopes this account has not granted yet (Mark read, New chat, replies).
pub fn missing(scopes: &str) -> Vec<&'static str> {
    let got: Vec<&str> = scopes.split_whitespace().collect();
    SCOPES.iter().copied().filter(|s| !got.contains(s)).collect()
}

/// A readState PATCH body: read now, or unread (read time just before the last activity).
pub fn read_state(read: bool, now_ms: i64, active_ms: Option<i64>) -> (Value, i64) {
    let t = if read { now_ms.max(active_ms.unwrap_or(0)) } else { active_ms.unwrap_or(now_ms) - 1000 };
    (json!({ "lastReadTime": crate::calendar::iso_utc(t) }), t)
}

/// spaces.setup body for a new direct message (one person) or group chat (several).
pub fn setup_body(emails: &[String]) -> Res<Value> {
    let mut seen = std::collections::HashSet::new();
    let list: Vec<&String> = emails.iter().filter(|e| e.contains('@') && seen.insert(e.to_lowercase())).collect();
    if list.is_empty() {
        return Err("Add at least one person.".into());
    }
    if list.len() > 20 {
        return Err("A group chat here can start with up to 20 people.".into());
    }
    let kind = if list.len() == 1 { "DIRECT_MESSAGE" } else { "GROUP_CHAT" };
    let members: Vec<Value> = list.iter().map(|e| json!({ "member": { "name": format!("users/{e}"), "type": "HUMAN" } })).collect();
    Ok(json!({ "space": { "spaceType": kind }, "memberships": members }))
}

/// True when the granted scopes allow sending.
pub fn send_ok(scopes: &str) -> bool {
    scopes.split_whitespace().any(|s| s == SEND_SCOPE || s == "https://www.googleapis.com/auth/chat.messages")
}

/// The messages.create body and query. A thread name replies in that thread.
pub fn send_body(text: &str, thread: Option<&str>) -> Res<(Value, &'static str)> {
    let t = text.trim_end();
    if t.trim().is_empty() {
        return Err("Write a message first.".into());
    }
    if t.len() > 32_000 {
        return Err("The message is too long for Google Chat.".into());
    }
    Ok(match thread.filter(|x| x.starts_with("spaces/")) {
        Some(th) => (json!({ "text": t, "thread": { "name": th } }), "?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD"),
        None => (json!({ "text": t }), ""),
    })
}

// ---------------- pure helpers (unit-tested) ----------------

/// True when the granted scopes allow reading spaces and messages.
pub fn scope_ok(scopes: &str) -> bool {
    let got: Vec<&str> = scopes.split_whitespace().collect();
    SCOPES[..2].iter().all(|s| got.contains(s))
}

/// "spaces/AAA" -> "AAA".
pub fn short(name: &str) -> &str {
    name.rsplit('/').next().unwrap_or(name)
}

/// Unread when there was activity after my last read.
pub fn unread(last_active: Option<i64>, last_read: Option<i64>) -> bool {
    match (last_active, last_read) {
        (Some(a), Some(r)) => a > r,
        (Some(_), None) => true,
        _ => false,
    }
}

/// The title of a space: its own name, else the other people in it.
pub fn title(space: &Value, others: &[String]) -> String {
    let d = space["displayName"].as_str().unwrap_or("").trim();
    if !d.is_empty() {
        return d.to_string();
    }
    if others.is_empty() {
        return if space["spaceType"] == "DIRECT_MESSAGE" { "Direct message".into() } else { "Group chat".into() };
    }
    if others.len() <= 3 { others.join(", ") } else { format!("{}, {} +{}", others[0], others[1], others.len() - 2) }
}

/// A link that opens the space in Google Chat as this account.
pub fn web_link(space: &Value, account: &str) -> String {
    let id = short(space["name"].as_str().unwrap_or(""));
    let kind = if space["spaceType"] == "SPACE" { "room" } else { "dm" };
    format!("https://chat.google.com/{kind}/{id}?authuser={}", urlencoding::encode(account))
}

/// Plain text of a message, short enough for a list row.
pub fn preview(msg: &Value, max: usize) -> String {
    let mut t = msg["text"].as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() {
        let n = msg["attachment"].as_array().map(|a| a.len()).unwrap_or(0);
        t = if n > 0 { format!("[{n} attachment{}]", if n == 1 { "" } else { "s" }) } else if msg["cardsV2"].is_array() { "[card]".into() } else { String::new() };
    }
    if t.chars().count() > max {
        t = t.chars().take(max).collect::<String>() + "…";
    }
    t
}

/// Turn a Chat or People API error into words the UI can act on.
pub fn api_error(email: &str, status: u16, j: &Value, client_id: &str) -> String {
    let msg = j["error"]["message"].as_str().unwrap_or("").to_string();
    let all = j.to_string();
    let p = project_number(client_id);
    if status == 403 && (all.contains("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || all.contains("insufficientPermissions") || msg.contains("insufficient authentication scopes")) {
        return format!("{OFF}:{email}: Google Chat is off for this account. Sign in again and allow chat access.");
    }
    if all.contains("SERVICE_DISABLED") || all.contains("accessNotConfigured") || msg.contains("has not been used in project") {
        let api = if all.contains("people.googleapis.com") { "people.googleapis.com" } else { "chat.googleapis.com" };
        return format!("The {api} API is off in Google Cloud project {p}. Turn it on at https://console.cloud.google.com/apis/library/{api}?project={p}, wait 2 minutes, then try again.");
    }
    if status == 404 && msg.to_lowercase().contains("chat app not found") {
        return format!("Google Chat needs a Chat app set up in project {p}. Open https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project={p}, give it a name, an avatar URL and a description, then save.");
    }
    format!("Google Chat ({email}): {status} {msg}")
}

/// Largest chat image fetched by itself for a thumbnail. Bigger ones wait for a click.
pub const THUMB_MAX: usize = 10 * 1024 * 1024;
/// Largest chat file fetched for the viewer. Bigger ones open in Google Chat.
pub const MEDIA_MAX: usize = 25 * 1024 * 1024;

/// Image types the viewer shows (HEIC only where the web view can draw it).
pub fn image_mime(mime: &str) -> bool {
    matches!(mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp" | "image/heic")
}

/// A link a person can open in the browser for this attachment: the Drive file, or
/// Google Chat's own download address. Only https Google hosts; anything else is dropped.
fn attachment_link(a: &Value) -> Option<String> {
    if let Some(id) = a["driveDataRef"]["driveFileId"].as_str().filter(|s| !s.is_empty()) {
        return Some(format!("https://drive.google.com/open?id={}", urlencoding::encode(id)));
    }
    let u = a["downloadUri"].as_str()?;
    let url = reqwest::Url::parse(u).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let google = host == "google.com" || host.ends_with(".google.com") || host.ends_with(".googleusercontent.com");
    (url.scheme() == "https" && google && url.username().is_empty()).then(|| url.to_string())
}

/// One attachment of a chat message, for the UI: its name and type, the media resource
/// for an uploaded file (the bytes come through `chat_media`), and a browser link.
pub fn attachment_view(a: &Value) -> Value {
    let mime = a["contentType"].as_str().unwrap_or("");
    let resource = a["attachmentDataRef"]["resourceName"].as_str().filter(|r| media_path(r).is_some());
    json!({
        "name": a["contentName"].as_str().filter(|n| !n.trim().is_empty()).unwrap_or("file"),
        "mime": mime,
        "resource": resource,
        "image": resource.is_some() && image_mime(mime),
        "link": attachment_link(a),
    })
}

/// The URL path for a media download, or None for a resource name that is not safe to
/// put in a URL. Google's names are opaque tokens; only these characters are allowed.
pub fn media_path(resource: &str) -> Option<String> {
    let ok = !resource.is_empty()
        && resource.len() <= 2048
        && !resource.contains("..")
        && !resource.starts_with('/')
        && resource.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '=' | '+'));
    ok.then(|| resource.split('/').map(|seg| urlencoding::encode(seg).into_owned()).collect::<Vec<_>>().join("/"))
}

/// Bytes of one uploaded chat attachment (Chat API media.download). Needs
/// chat.messages.readonly, which chat sign-in already asks for. Not stored on disk.
pub async fn media(app: &App, account: &str, resource: &str, max: usize) -> Res<Vec<u8>> {
    if slack::is_slack(account) {
        return Err("Slack files are not shown here yet. Open the chat in Slack.".into());
    }
    known(account)?;
    let path = media_path(resource).ok_or("Bad attachment")?;
    let url = format!("{CHAT}/media/{path}?alt=media");
    for attempt in 0..2 {
        let tok = app.gmail.token(account).await?;
        let mut r = app.gmail.http.get(&url).bearer_auth(tok).send().await.map_err(|e| format!("Network: {e}"))?;
        let status = r.status().as_u16();
        if status == 401 && attempt == 0 {
            app.gmail.forget(account);
            continue;
        }
        if !(200..300).contains(&status) {
            let j: Value = r.json().await.unwrap_or(Value::Null);
            return Err(api_error(account, status, &j, &app.gmail.client().id));
        }
        let too_big = || format!("too-big: This file is over {} MB. Open it in Google Chat.", max / (1024 * 1024));
        if r.content_length().is_some_and(|n| n as usize > max) {
            return Err(too_big());
        }
        let mut out = Vec::new();
        while let Some(chunk) = r.chunk().await.map_err(|e| format!("Network: {e}"))? {
            if out.len() + chunk.len() > max {
                return Err(too_big());
            }
            out.extend_from_slice(&chunk);
        }
        return Ok(out);
    }
    Err("Google Chat did not answer".into())
}

/// `chat_media` for the UI and the paired page: standard base64, like `attachment_data`.
/// A thumbnail stops at [THUMB_MAX]; the viewer at [MEDIA_MAX].
pub async fn media_b64(app: &App, account: &str, resource: &str, thumb: bool) -> Res<String> {
    use base64::Engine;
    let bytes = media(app, account, resource, if thumb { THUMB_MAX } else { MEDIA_MAX }).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

// ---------------- API calls ----------------

async fn call(app: &App, email: &str, url: &str) -> Res<Value> {
    request(app, email, url, None).await
}

async fn request(app: &App, email: &str, url: &str, body: Option<&Value>) -> Res<Value> {
    request_m(app, email, if body.is_some() { reqwest::Method::POST } else { reqwest::Method::GET }, url, body).await
}

async fn request_m(app: &App, email: &str, method: reqwest::Method, url: &str, body: Option<&Value>) -> Res<Value> {
    let mut wait = 1;
    for attempt in 0..3 {
        let tok = app.gmail.token(email).await?;
        let mut rb = app.gmail.http.request(method.clone(), url);
        if let Some(b) = body {
            rb = rb.json(b);
        }
        let r = match rb.bearer_auth(tok).send().await {
            Ok(r) => r,
            Err(_) if attempt < 2 && body.is_none() => { tokio::time::sleep(Duration::from_secs(wait)).await; wait *= 2; continue; }
            Err(e) => return Err(format!("Network: {e}")),
        };
        let status = r.status().as_u16();
        if std::env::var_os("MAILVIEW_DEBUG").is_some() {
            eprintln!("chat {} {} -> {}", if body.is_some() { "POST" } else { "GET" }, url.split('?').next().unwrap_or(""), status);
        }
        if status == 401 && attempt == 0 {
            app.gmail.forget(email);
            continue;
        }
        // A POST is not retried on 5xx: Google may have posted it already.
        if (status == 429 || (status >= 500 && body.is_none())) && attempt < 2 {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            wait *= 2;
            continue;
        }
        let j: Value = r.json().await.unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            if body.is_some() && status == 403 && j.to_string().contains("SCOPE_INSUFFICIENT") {
                return Err(format!("{SEND_OFF}:{email}: Mailview needs one more Google permission for this. Turn on chat again for {email} and allow every box."));
            }
            return Err(api_error(email, status, &j, &app.gmail.client().id));
        }
        return Ok(j);
    }
    Err("Google Chat did not answer".into())
}

pub async fn has_chat(app: &App, email: &str) -> bool {
    if app.gmail.scopes(email).is_none() {
        app.gmail.forget(email);
        let _ = app.gmail.token(email).await;
    }
    app.gmail.scopes(email).map(|s| scope_ok(&s)).unwrap_or(false)
}

/// My Chat user id ("users/123"), found once from my membership in a space.
async fn my_id(app: &App, account: &str, space: &str) -> Option<String> {
    let k = format!("chat_me:{account}");
    if let Some(v) = app.store.kv_get(&k) {
        return Some(v);
    }
    let j = call(app, account, &format!("{CHAT}/{space}/members/{}", urlencoding::encode(account))).await.ok()?;
    let id = j["member"]["name"].as_str()?.to_string();
    app.store.kv_set(&k, &id);
    Some(id)
}

/// Display names for Chat user ids, through the People API directory. Cached in kv.
async fn names(app: &App, account: &str, ids: &[String]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut ask = vec![];
    for id in ids {
        match app.store.kv_get(&format!("chat_name:{id}")) {
            Some(n) => { out.insert(id.clone(), n); }
            None => ask.push(id.clone()),
        }
    }
    for chunk in ask.chunks(50) {
        let q: Vec<String> = chunk.iter().map(|id| format!("resourceNames=people/{}", short(id))).collect();
        let url = format!("{PEOPLE}/people:batchGet?{}&personFields=names,emailAddresses&sources=READ_SOURCE_TYPE_PROFILE&sources=READ_SOURCE_TYPE_DOMAIN_CONTACT", q.join("&"));
        let Ok(j) = call(app, account, &url).await else { break };
        for r in j["responses"].as_array().into_iter().flatten() {
            let id = format!("users/{}", short(r["requestedResourceName"].as_str().unwrap_or("")));
            let p = &r["person"];
            let n = p["names"][0]["displayName"].as_str().or(p["emailAddresses"][0]["value"].as_str());
            if let Some(n) = n {
                app.store.kv_set(&format!("chat_name:{id}"), n);
                out.insert(id, n.to_string());
            }
        }
    }
    out
}

fn name_of(names: &HashMap<String, String>, id: &str) -> String {
    names.get(id).cloned().unwrap_or_else(|| "Someone".into())
}

/// The other people in a group chat or direct message (not named spaces).
async fn others(app: &App, account: &str, space: &str, me: Option<&str>) -> Vec<String> {
    let Ok(j) = call(app, account, &format!("{CHAT}/{space}/members?pageSize=20")).await else { return vec![] };
    let ids: Vec<String> = j["memberships"].as_array().into_iter().flatten()
        .filter_map(|m| m["member"]["name"].as_str())
        .filter(|id| Some(*id) != me && id.starts_with("users/"))
        .map(String::from)
        .collect();
    let n = names(app, account, &ids).await;
    ids.iter().map(|id| name_of(&n, id)).collect()
}

/// Refresh one account. Returns true when something changed.
async fn sync_account(app: &App, account: &str) -> Res<bool> {
    if !has_chat(app, account).await {
        return Err(format!("{OFF}:{account}"));
    }
    let key = format!("chat:{account}");
    let old: Vec<Value> = app.store.kv_get(&key).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let old: HashMap<String, Value> = old.into_iter().filter_map(|s| Some((s["name"].as_str()?.to_string(), s))).collect();
    let mut spaces = vec![];
    let mut token = String::new();
    for _ in 0..5 {
        let mut url = format!("{CHAT}/spaces?pageSize=200");
        if !token.is_empty() {
            url.push_str(&format!("&pageToken={}", urlencoding::encode(&token)));
        }
        let j = call(app, account, &url).await?;
        spaces.extend(j["spaces"].as_array().cloned().unwrap_or_default());
        match j["nextPageToken"].as_str() {
            Some(t) if !t.is_empty() => token = t.into(),
            _ => break,
        }
    }
    let mut changed = old.len() != spaces.len();
    let mut me: Option<String> = app.store.kv_get(&format!("chat_me:{account}"));
    let mut out = vec![];
    for s in spaces.iter().filter(|s| s["singleUserBotDm"].as_bool() != Some(true)) {
        let name = s["name"].as_str().unwrap_or("").to_string();
        let active = s["lastActiveTime"].as_str().and_then(parse_rfc3339);
        let prev = old.get(&name);
        if let Some(p) = prev {
            if p["active"].as_i64() == active && active.is_some() {
                out.push(p.clone());
                continue;
            }
        }
        changed = true;
        if me.is_none() {
            me = my_id(app, account, &name).await;
        }
        let last = call(app, account, &format!("{CHAT}/{name}/messages?pageSize=1&orderBy={}", urlencoding::encode("createTime desc"))).await.ok();
        let msg = last.as_ref().and_then(|j| j["messages"][0].as_object()).map(|m| Value::Object(m.clone())).unwrap_or(Value::Null);
        let read = call(app, account, &format!("{CHAT}/users/me/{name}/spaceReadState")).await.ok()
            .and_then(|j| j["lastReadTime"].as_str().and_then(parse_rfc3339));
        let ppl = if s["displayName"].as_str().unwrap_or("").is_empty() {
            match prev.and_then(|p| p["others"].as_array()) {
                Some(o) if !o.is_empty() => o.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
                _ => others(app, account, &name, me.as_deref()).await,
            }
        } else {
            vec![]
        };
        let sender = msg["sender"]["name"].as_str().unwrap_or("").to_string();
        let from = if sender.is_empty() { String::new() } else if Some(sender.as_str()) == me.as_deref() { "You".into() } else { name_of(&names(app, account, &[sender.clone()]).await, &sender) };
        out.push(json!({
            "source": "gchat",
            "account": account,
            "name": name,
            "kind": s["spaceType"],
            "title": title(s, &ppl),
            "others": ppl,
            "active": active,
            "read": read,
            "unread": unread(active, read) && from != "You",
            "from": from,
            "preview": preview(&msg, 140),
            "link": web_link(s, account),
        }));
    }
    if changed {
        app.store.kv_set(&key, &Value::Array(out).to_string());
    }
    Ok(changed)
}

/// Background loop: refresh chat every minute for accounts that have chat access.
pub async fn sync_loop(app: std::sync::Arc<App>) {
    tokio::time::sleep(Duration::from_secs(8)).await;
    loop {
        refresh(&app).await;
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}

/// Refresh every account now. Returns the error per account (chat-off is quiet).
pub async fn refresh(app: &App) -> Vec<Value> {
    let mut errs = vec![];
    let mut any = false;
    for a in accounts() {
        match sync_account(app, &a.email).await {
            Ok(c) => any |= c,
            Err(e) if e.starts_with(OFF) => {}
            Err(e) => {
                app.store.kv_set(&format!("chat_err:{}", a.email), &e);
                errs.push(json!({ "account": a.email, "error": e }));
                continue;
            }
        }
        app.store.kv_del(&format!("chat_err:{}", a.email));
    }
    for acct in slack::accounts(app) {
        match slack::sync_team(app, &acct).await {
            Ok(c) => {
                any |= c;
                app.store.kv_del(&format!("chat_err:{acct}"));
            }
            Err(e) => {
                app.store.kv_set(&format!("chat_err:{acct}"), &e);
                errs.push(json!({ "account": acct, "error": e }));
            }
        }
    }
    if any {
        let _ = app.handle.emit("chats", ());
    }
    errs
}

/// Send one message the user typed and sent in the conversation view.
pub async fn send(app: &App, account: &str, space: &str, text: &str, thread: Option<&str>) -> Res<Value> {
    if slack::is_slack(account) {
        return slack::send(app, account, space, text, thread).await;
    }
    known(account)?;
    if !space.starts_with("spaces/") || space.contains("..") {
        return Err("Bad space".into());
    }
    if !app.gmail.scopes(account).map(|s| send_ok(&s)).unwrap_or(false) {
        return Err(format!("{SEND_OFF}:{account}: Mailview cannot send chats from this account yet. Turn on chat again to allow sending."));
    }
    let (body, q) = send_body(text, thread)?;
    let r = request(app, account, &format!("{CHAT}/{space}/messages{q}"), Some(&body)).await?;
    Ok(json!({ "id": r["name"], "thread": r["thread"]["name"] }))
}

/// Mark one conversation read (or unread) in Google Chat, and in the local list.
pub async fn mark_read(app: &App, account: &str, space: &str, read: bool) -> Res<()> {
    if slack::is_slack(account) {
        return slack::mark_read(app, account, space, read).await;
    }
    known(account)?;
    if !space.starts_with("spaces/") || space.contains("..") {
        return Err("Bad space".into());
    }
    let key = format!("chat:{account}");
    let mut list: Vec<Value> = app.store.kv_get(&key).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let active = list.iter().find(|c| c["name"] == space).and_then(|c| c["active"].as_i64());
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let (body, t) = read_state(read, now, active);
    request_m(app, account, reqwest::Method::PATCH, &format!("{CHAT}/users/me/{space}/spaceReadState?updateMask=lastReadTime"), Some(&body)).await?;
    for c in list.iter_mut().filter(|c| c["name"] == space) {
        c["read"] = json!(t);
        c["unread"] = json!(!read);
    }
    app.store.kv_set(&key, &Value::Array(list).to_string());
    Ok(())
}

/// Start a chat with these people (or find the direct message that exists) and send
/// the first message the user typed. Returns the space name.
pub async fn start(app: &App, account: &str, emails: &[String], text: &str) -> Res<String> {
    if slack::is_slack(account) {
        return slack::start(app, account, emails, text).await;
    }
    known(account)?;
    let (msg, _) = send_body(text, None)?;
    let body = setup_body(emails)?;
    let mut space = None;
    if body["space"]["spaceType"] == "DIRECT_MESSAGE" {
        let who = body["memberships"][0]["member"]["name"].as_str().unwrap_or("");
        if let Ok(j) = call(app, account, &format!("{CHAT}/spaces:findDirectMessage?name={}", urlencoding::encode(who))).await {
            space = j["name"].as_str().map(String::from);
        }
    }
    let space = match space {
        Some(s) => s,
        None => request(app, account, &format!("{CHAT}/spaces:setup"), Some(&body)).await?["name"].as_str().ok_or("Google did not make the chat")?.to_string(),
    };
    request(app, account, &format!("{CHAT}/{space}/messages"), Some(&msg)).await?;
    Ok(space)
}

/// People in the directory whose name or address matches, for New chat.
pub async fn find_people(app: &App, account: &str, q: &str) -> Res<Vec<Value>> {
    if slack::is_slack(account) {
        return slack::find_people(app, account, q).await;
    }
    known(account)?;
    if q.trim().len() < 2 {
        return Ok(vec![]);
    }
    let url = format!("{PEOPLE}/people:searchDirectoryPeople?query={}&readMask=names,emailAddresses&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE&pageSize=8", urlencoding::encode(q.trim()));
    let j = call(app, account, &url).await?;
    Ok(j["people"].as_array().into_iter().flatten().filter_map(|p| {
        let e = p["emailAddresses"][0]["value"].as_str()?;
        Some(json!({ "name": p["names"][0]["displayName"].as_str().unwrap_or(e), "email": e }))
    }).collect())
}

/// Chat access per account, for the UI.
pub async fn status(app: &App) -> Vec<Value> {
    let mut out = vec![];
    for a in accounts() {
        let on = has_chat(app, &a.email).await;
        let sc = app.gmail.scopes(&a.email).unwrap_or_default();
        let send = on && send_ok(&sc);
        let full = on && missing(&sc).is_empty();
        out.push(json!({ "email": a.email, "chat": on, "send": send, "full": full, "error": app.store.kv_get(&format!("chat_err:{}", a.email)) }));
    }
    out.extend(slack::status(app));
    out
}

/// A Google account or a connected Slack workspace.
fn known_any(app: &App, account: &str) -> Res<()> {
    if slack::is_slack(account) { slack::known(app, account) } else { known(account) }
}

/// Mailview's own star and mute marks: {"<account> <space>": {"starred": bool, "muted": bool}}.
fn flags(app: &App) -> serde_json::Map<String, Value> {
    app.store.kv_get("chat_flags").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

/// Star or mute a conversation (only in Mailview; Google Chat does not change).
pub fn set_flag(app: &App, account: &str, space: &str, flag: &str, on: bool) -> Res<()> {
    known_any(app, account)?;
    if flag != "starred" && flag != "muted" {
        return Err("Use starred or muted".into());
    }
    let mut all = flags(app);
    let k = format!("{account} {space}");
    let mut f = all.remove(&k).unwrap_or_else(|| json!({}));
    f[flag] = json!(on);
    if f["starred"] == true || f["muted"] == true || f["group"].is_string() {
        all.insert(k, f);
    }
    app.store.kv_set("chat_flags", &Value::Object(all).to_string());
    Ok(())
}

/// Put a conversation in a Mailview group (one group each), or take it out (empty name).
pub fn set_group(app: &App, account: &str, space: &str, group: &str) -> Res<()> {
    known_any(app, account)?;
    let g = group.trim();
    if g.chars().count() > 40 {
        return Err("Use a shorter group name.".into());
    }
    let mut all = flags(app);
    let k = format!("{account} {space}");
    let mut f = all.remove(&k).unwrap_or_else(|| json!({}));
    if g.is_empty() {
        f.as_object_mut().map(|o| o.remove("group"));
    } else {
        f["group"] = json!(g);
    }
    if f["starred"] == true || f["muted"] == true || f["group"].is_string() {
        all.insert(k, f);
    }
    app.store.kv_set("chat_flags", &Value::Object(all).to_string());
    Ok(())
}

/// All cached conversations, newest first, with my star and mute marks.
pub fn list(app: &App) -> Vec<Value> {
    let f = flags(app);
    let mut keys: Vec<String> = accounts().iter().map(|a| a.email.clone()).collect();
    keys.extend(slack::accounts(app));
    let mut all: Vec<Value> = keys
        .iter()
        .flat_map(|a| app.store.kv_get(&format!("chat:{a}")).and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok()).unwrap_or_default())
        // A Slack conversation shows once its newest message is known.
        .filter(|c| c["source"] != "slack" || c["latest"].is_string())
        .collect();
    for c in all.iter_mut() {
        let m = &f.get(&format!("{} {}", c["account"].as_str().unwrap_or(""), c["name"].as_str().unwrap_or(""))).cloned().unwrap_or(Value::Null);
        c["starred"] = json!(m["starred"] == true);
        c["muted"] = json!(m["muted"] == true);
        c["group"] = m["group"].clone();
    }
    all.sort_by_key(|s| -s["active"].as_i64().unwrap_or(0));
    all
}

/// The newest messages of one space, oldest first. Not stored on disk.
pub async fn messages(app: &App, account: &str, space: &str) -> Res<Vec<Value>> {
    if slack::is_slack(account) {
        return slack::messages(app, account, space).await;
    }
    known(account)?;
    if !space.starts_with("spaces/") || space.contains("..") {
        return Err("Bad space".into());
    }
    let me = app.store.kv_get(&format!("chat_me:{account}"));
    let j = call(app, account, &format!("{CHAT}/{space}/messages?pageSize=50&orderBy={}", urlencoding::encode("createTime desc"))).await?;
    let msgs = j["messages"].as_array().cloned().unwrap_or_default();
    let ids: Vec<String> = msgs.iter().filter_map(|m| m["sender"]["name"].as_str().map(String::from)).collect::<std::collections::HashSet<_>>().into_iter().collect();
    let n = names(app, account, &ids).await;
    let mut out: Vec<Value> = msgs
        .iter()
        .map(|m| {
            let s = m["sender"]["name"].as_str().unwrap_or("");
            let mine = Some(s) == me.as_deref();
            json!({
                "id": m["name"],
                "from": if mine { "You".to_string() } else if m["sender"]["type"] == "BOT" { "App".to_string() } else { name_of(&n, s) },
                "mine": mine,
                "time": m["createTime"].as_str().and_then(parse_rfc3339),
                "text": m["text"].as_str().unwrap_or(""),
                "attachments": m["attachment"].as_array().into_iter().flatten().map(attachment_view).collect::<Vec<_>>(),
                "thread": m["thread"]["name"],
                "edited": m["lastUpdateTime"].is_string(),
            })
        })
        .collect();
    out.reverse();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scopes_and_unread() {
        assert!(scope_ok(&SCOPES.join(" ")));
        assert!(!scope_ok("https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/chat.spaces.readonly"));
        assert!(unread(Some(5), Some(3)));
        assert!(!unread(Some(3), Some(5)));
        assert!(unread(Some(3), None));
        assert!(!unread(None, None));
    }

    #[test]
    fn send_rules() {
        assert!(send_ok("https://www.googleapis.com/auth/chat.messages.create"));
        assert!(!send_ok("https://www.googleapis.com/auth/chat.messages.readonly"));
        assert!(send_body("   ", None).is_err());
        let (b, q) = send_body("hi\n", None).unwrap();
        assert_eq!(b, json!({ "text": "hi" }));
        assert_eq!(q, "");
        let (b, q) = send_body("ok", Some("spaces/A/threads/T")).unwrap();
        assert_eq!(b["thread"]["name"], "spaces/A/threads/T");
        assert!(q.contains("REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD"));
        assert_eq!(send_body("ok", Some("bad")).unwrap().1, "");
    }

    #[test]
    fn read_setup_missing() {
        let (b, t) = read_state(true, 5000, Some(9000));
        assert_eq!(t, 9000);
        assert!(b["lastReadTime"].as_str().unwrap().ends_with('Z'));
        assert_eq!(read_state(false, 5000, Some(9000)).1, 8000);
        let one = setup_body(&["a@x.com".into(), "A@x.com".into()]).unwrap();
        assert_eq!(one["space"]["spaceType"], "DIRECT_MESSAGE");
        assert_eq!(one["memberships"][0]["member"]["name"], "users/a@x.com");
        let two = setup_body(&["a@x.com".into(), "b@x.com".into()]).unwrap();
        assert_eq!(two["space"]["spaceType"], "GROUP_CHAT");
        assert!(setup_body(&["nope".into()]).is_err());
        assert_eq!(missing(&SCOPES.join(" ")).len(), 0);
        assert!(missing("https://www.googleapis.com/auth/chat.spaces.readonly").contains(&SEND_SCOPE));
    }

    #[test]
    fn titles_and_links() {
        let room = json!({ "name": "spaces/AAA", "displayName": "Ops", "spaceType": "SPACE" });
        assert_eq!(title(&room, &[]), "Ops");
        assert_eq!(web_link(&room, "me@x.com"), "https://chat.google.com/room/AAA?authuser=me%40x.com");
        let dm = json!({ "name": "spaces/BBB", "spaceType": "DIRECT_MESSAGE" });
        assert_eq!(title(&dm, &["Ann Lee".into()]), "Ann Lee");
        assert_eq!(title(&dm, &[]), "Direct message");
        assert!(web_link(&dm, "me@x.com").starts_with("https://chat.google.com/dm/BBB"));
        let g = json!({ "name": "spaces/C", "spaceType": "GROUP_CHAT", "displayName": "" });
        let four: Vec<String> = ["A", "B", "C", "D"].iter().map(|s| s.to_string()).collect();
        assert_eq!(title(&g, &four), "A, B +2");
    }

    #[test]
    fn previews() {
        assert_eq!(preview(&json!({ "text": "hi\n  there" }), 50), "hi there");
        assert_eq!(preview(&json!({ "text": "abcdef" }), 3), "abc…");
        assert_eq!(preview(&json!({ "attachment": [{}, {}] }), 50), "[2 attachments]");
        assert_eq!(preview(&Value::Null, 50), "");
    }

    #[test]
    fn attachments_for_the_ui() {
        let img = json!({ "name": "spaces/A/messages/B/attachments/C", "contentName": "photo.png", "contentType": "image/png", "source": "UPLOADED_CONTENT",
            "attachmentDataRef": { "resourceName": "ClxBQUFB/Q1d4=+x_y-z" }, "downloadUri": "https://chat.google.com/api/get_attachment_url?url_type=DOWNLOAD_URL&content_type=image/png" });
        let v = attachment_view(&img);
        assert_eq!(v["name"], "photo.png");
        assert_eq!(v["image"], true);
        assert_eq!(v["resource"], "ClxBQUFB/Q1d4=+x_y-z");
        assert!(v["link"].as_str().unwrap().starts_with("https://chat.google.com/api/get_attachment_url"));
        let pdf = json!({ "contentName": "plan.pdf", "contentType": "application/pdf", "attachmentDataRef": { "resourceName": "abc" } });
        assert_eq!(attachment_view(&pdf)["image"], false);
        assert_eq!(attachment_view(&pdf)["resource"], "abc");
        assert!(attachment_view(&pdf)["link"].is_null());
        let drive = json!({ "contentName": "Budget", "contentType": "application/vnd.google-apps.spreadsheet", "source": "DRIVE_FILE", "driveDataRef": { "driveFileId": "1a&b" } });
        let d = attachment_view(&drive);
        assert_eq!(d["image"], false);
        assert!(d["resource"].is_null());
        assert_eq!(d["link"], "https://drive.google.com/open?id=1a%26b");
        // An image from Drive has no media resource, so no thumbnail.
        let dimg = json!({ "contentName": "x.png", "contentType": "image/png", "driveDataRef": { "driveFileId": "z" } });
        assert_eq!(attachment_view(&dimg)["image"], false);
        // Odd links and names are dropped.
        for u in ["http://chat.google.com/x", "https://evil.example/x", "https://google.com.evil.example/x", "javascript:alert(1)", "https://u:p@chat.google.com/x"] {
            assert!(attachment_view(&json!({ "downloadUri": u }))["link"].is_null(), "{u}");
        }
        assert_eq!(attachment_view(&json!({ "contentName": "  " }))["name"], "file");
        assert!(attachment_view(&json!({ "contentType": "image/png", "attachmentDataRef": { "resourceName": "../x" } }))["resource"].is_null());
        assert!(image_mime("image/jpeg") && image_mime("IMAGE/WEBP") && image_mime("image/heic"));
        assert!(!image_mime("image/svg+xml") && !image_mime("text/html"));
    }

    #[test]
    fn media_paths() {
        assert_eq!(media_path("abc").as_deref(), Some("abc"));
        assert_eq!(media_path("a/b=+c").as_deref(), Some("a/b%3D%2Bc"));
        for bad in ["", "../x", "a/../b", "/abs", "a?alt=json", "a#b", "a b", "a%2F", "spaces/x\\y"] {
            assert!(media_path(bad).is_none(), "{bad}");
        }
        assert!(media_path(&"a".repeat(3000)).is_none());
    }

    #[test]
    fn errors() {
        let j = json!({ "error": { "code": 403, "message": "Request had insufficient authentication scopes.", "details": [{ "reason": "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } });
        assert!(api_error("me@x.com", 403, &j, "9-a").starts_with("chat-off:me@x.com"));
        let j = json!({ "error": { "code": 403, "message": "Google Chat API has not been used in project 9 before or it is disabled.", "details": [{ "reason": "SERVICE_DISABLED", "metadata": { "service": "chat.googleapis.com" } }] } });
        assert!(api_error("me@x.com", 403, &j, "9-a").contains("library/chat.googleapis.com?project=9"));
        let j = json!({ "error": { "code": 404, "message": "Google Chat app not found. To create a Chat app, you must turn on the Chat API and configure the app in the Google Cloud console." } });
        assert!(api_error("me@x.com", 404, &j, "9-a").contains("hangouts-chat?project=9"));
    }
}
