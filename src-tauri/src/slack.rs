//! Slack: the channels, group DMs and DMs of each connected workspace, shown in the
//! same Chats list as Google Chat. A workspace is connected with a User OAuth Token
//! (xoxp-) that the user pastes in Settings. The token is kept in the keychain only.
//! A message is sent only when the user presses Send; Claude (MCP) and background
//! tasks never send.
//!
//! Account key: "slack:<team id>". Cost per workspace per minute: one
//! users.conversations call, plus conversations.info and conversations.history
//! (limit 1) for at most BUDGET conversations (DMs and new ones first).

use crate::gmail::{kc_del, kc_set, Res, KC_SERVICE};
use crate::App;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;

const API: &str = "https://slack.com/api";
pub const PREFIX: &str = "slack:";
pub const OFF: &str = "slack-off";
const BUDGET: usize = 20;

pub fn is_slack(account: &str) -> bool {
    account.starts_with(PREFIX)
}

fn team_of(account: &str) -> &str {
    account.strip_prefix(PREFIX).unwrap_or("")
}

// ---------------- pure helpers (tested) ----------------

/// A Slack ts ("1700000000.123456") as epoch ms.
pub fn ts_ms(ts: &str) -> Option<i64> {
    let (s, f) = ts.split_once('.').unwrap_or((ts, "0"));
    let s: i64 = s.parse().ok()?;
    let f = format!("{:0<3}", &f[..f.len().min(3)]);
    Some(s * 1000 + f.parse::<i64>().ok()?)
}

/// The ts just before this one, so that marking read up to it leaves `ts` unread.
pub fn ts_before(ts: &str) -> Option<String> {
    let (s, f) = ts.split_once('.')?;
    let n: i64 = format!("{s}{f:0<6}").parse().ok()?;
    let n = n - 1;
    Some(format!("{}.{:06}", n / 1_000_000, n % 1_000_000))
}

pub fn kind(ch: &Value) -> &'static str {
    if ch["is_im"] == true {
        "DIRECT_MESSAGE"
    } else if ch["is_mpim"] == true {
        "GROUP_CHAT"
    } else {
        "SPACE"
    }
}

/// "mpdm-ann--bob--cy-1" -> ["ann", "bob", "cy"]
pub fn mpim_handles(name: &str) -> Vec<String> {
    let n = name.strip_prefix("mpdm-").unwrap_or(name);
    let n = n.rsplit_once('-').map(|(a, b)| if b.chars().all(|c| c.is_ascii_digit()) { a } else { n }).unwrap_or(n);
    n.split("--").filter(|s| !s.is_empty()).map(String::from).collect()
}

/// Slack's markup to plain text: <@U1> -> @Name, <#C1|ops> -> #ops, <url|label> -> label (url).
pub fn plain(text: &str, names: &HashMap<String, String>) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        let Some(j) = rest[i..].find('>') else {
            out.push_str(&rest[i..]);
            rest = "";
            break;
        };
        let inner = &rest[i + 1..i + j];
        let (a, label) = inner.split_once('|').unwrap_or((inner, ""));
        if let Some(u) = a.strip_prefix('@') {
            out.push('@');
            out.push_str(if !label.is_empty() { label } else { names.get(u).map(|s| s.as_str()).unwrap_or(u) });
        } else if let Some(c) = a.strip_prefix('#') {
            out.push('#');
            out.push_str(if label.is_empty() { c } else { label });
        } else if let Some(sp) = a.strip_prefix('!') {
            out.push('@');
            out.push_str(if label.is_empty() { sp.split('^').next().unwrap_or(sp) } else { label });
        } else if label.is_empty() || label == a || a.strip_prefix("mailto:") == Some(label) {
            out.push_str(a.strip_prefix("mailto:").unwrap_or(a));
        } else {
            out.push_str(&format!("{label} ({a})"));
        }
        rest = &rest[i + j + 1..];
    }
    out.push_str(rest);
    out.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

pub fn short_text(s: &str, max: usize) -> String {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > max { format!("{}…", one.chars().take(max).collect::<String>()) } else { one }
}

/// Order of conversations to check this pass: never checked, then DMs, then oldest check.
pub fn pick(list: &[Value], n: usize) -> Vec<String> {
    let mut v: Vec<&Value> = list.iter().collect();
    v.sort_by_key(|c| (c["checked"].is_number(), c["kind"] == "SPACE", c["checked"].as_i64().unwrap_or(0)));
    v.into_iter().take(n).filter_map(|c| c["name"].as_str().map(String::from)).collect()
}

pub fn error_text(account: &str, e: &str) -> String {
    match e {
        "invalid_auth" | "not_authed" | "token_revoked" | "token_expired" | "account_inactive" => {
            format!("{OFF}:{account}: Slack does not accept the token any more. Paste a new User OAuth Token in Settings → Slack.")
        }
        "missing_scope" => format!("{OFF}:{account}: The Slack app needs more scopes. Add the scopes from the README, reinstall the app, and paste the new token in Settings → Slack."),
        "ratelimited" => "Slack: too many requests. Mailview tries again in a minute.".into(),
        "users_not_found" => "Slack: no person in this workspace has that address.".into(),
        "not_in_channel" | "channel_not_found" => "Slack: you are not in that conversation.".into(),
        other => format!("Slack: {other}"),
    }
}

// ---------------- workspaces ----------------

/// Connected workspaces: [{id, name, user, url}].
pub fn teams(app: &App) -> Vec<Value> {
    app.store.kv_get("slack_teams").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_teams(app: &App, t: &[Value]) {
    app.store.kv_set("slack_teams", &Value::Array(t.to_vec()).to_string());
}

pub fn known(app: &App, account: &str) -> Res<()> {
    if teams(app).iter().any(|t| t["id"] == team_of(account)) { Ok(()) } else { Err("Unknown Slack workspace".into()) }
}

fn me(app: &App, account: &str) -> String {
    teams(app).into_iter().find(|t| t["id"] == team_of(account)).and_then(|t| t["user"].as_str().map(String::from)).unwrap_or_default()
}

/// Check a pasted token with auth.test, keep it in the keychain, and add the workspace.
pub async fn connect(app: &App, token: &str) -> Res<Value> {
    let token = token.trim();
    if !token.starts_with("xoxp-") {
        return Err("Paste the User OAuth Token. It starts with xoxp-.".into());
    }
    let r = app.gmail.http.post(format!("{API}/auth.test")).bearer_auth(token).send().await.map_err(|e| format!("Network: {e}"))?;
    let j: Value = r.json().await.map_err(|_| "Slack did not answer")?;
    if j["ok"] != true {
        return Err(match j["error"].as_str().unwrap_or("error") {
            "invalid_auth" | "not_authed" | "token_revoked" | "token_expired" => "Slack does not accept this token. Copy the User OAuth Token again.".to_string(),
            e => format!("Slack: {e}"),
        });
    }
    let id = j["team_id"].as_str().ok_or("Slack did not give the workspace")?.to_string();
    kc_set(KC_SERVICE, &format!("{PREFIX}{id}"), token)?;
    let mut t = teams(app);
    t.retain(|x| x["id"] != id.as_str());
    let team = json!({ "id": id, "name": j["team"], "user": j["user_id"], "url": j["url"] });
    t.push(team.clone());
    save_teams(app, &t);
    app.store.kv_del(&format!("chat_err:{PREFIX}{id}"));
    Ok(team)
}

/// Forget a workspace: the token, the list and the name cache.
pub fn disconnect(app: &App, team: &str) {
    kc_del(KC_SERVICE, &format!("{PREFIX}{team}"));
    let mut t = teams(app);
    t.retain(|x| x["id"] != team);
    save_teams(app, &t);
    app.store.kv_del(&format!("chat:{PREFIX}{team}"));
    app.store.kv_del(&format!("chat_err:{PREFIX}{team}"));
    app.store.kv_del(&format!("slack_people:{team}"));
}

// ---------------- API calls ----------------

/// One Web API call. GET with query for reads, POST JSON for writes.
async fn api(app: &App, account: &str, method: &str, q: &[(&str, &str)], body: Option<&Value>) -> Res<Value> {
    let tok = crate::standby::token(account).ok_or_else(|| format!("{OFF}:{account}: No Slack token. Paste it in Settings → Slack."))?;
    let qs: String = q.iter().map(|(k, v)| format!("{k}={}", urlencoding::encode(v))).collect::<Vec<_>>().join("&");
    let url = if qs.is_empty() { format!("{API}/{method}") } else { format!("{API}/{method}?{qs}") };
    for attempt in 0..3 {
        let rb = match body {
            Some(b) => app.gmail.http.post(&url).json(b),
            None => app.gmail.http.get(&url),
        };
        let r = match rb.bearer_auth(&tok).send().await {
            Ok(r) => r,
            Err(_) if attempt < 2 && body.is_none() => { tokio::time::sleep(Duration::from_secs(2)).await; continue; }
            Err(e) => return Err(format!("Network: {e}")),
        };
        let status = r.status().as_u16();
        if std::env::var_os("MAILVIEW_DEBUG").is_some() {
            eprintln!("slack {method} -> {status}");
        }
        if status == 429 {
            let wait = r.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|s| s.parse().ok()).unwrap_or(5u64);
            if attempt < 2 && wait <= 30 {
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
            return Err(error_text(account, "ratelimited"));
        }
        let j: Value = r.json().await.unwrap_or(Value::Null);
        if j["ok"] != true {
            return Err(error_text(account, j["error"].as_str().unwrap_or("no answer")));
        }
        return Ok(j);
    }
    Err("Slack did not answer".into())
}

/// Display names for user ids, cached in kv.
async fn names(app: &App, account: &str, ids: &[String]) -> HashMap<String, String> {
    let team = team_of(account);
    let mut out = HashMap::new();
    for id in ids {
        let k = format!("slack_name:{team}:{id}");
        if let Some(n) = app.store.kv_get(&k) {
            out.insert(id.clone(), n);
            continue;
        }
        if let Ok(j) = api(app, account, "users.info", &[("user", id.as_str())], None).await {
            let u = &j["user"];
            let n = [&u["profile"]["display_name"], &u["real_name"], &u["name"]].iter().find_map(|v| v.as_str().filter(|s| !s.is_empty())).unwrap_or(id).to_string();
            app.store.kv_set(&k, &n);
            out.insert(id.clone(), n);
        }
    }
    out
}

// ---------------- sync ----------------

/// Refresh one workspace. Returns true when the list changed.
pub async fn sync_team(app: &App, account: &str) -> Res<bool> {
    let key = format!("chat:{account}");
    let old: Vec<Value> = app.store.kv_get(&key).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let team = teams(app).into_iter().find(|t| t["id"] == team_of(account)).ok_or("Unknown Slack workspace")?;
    let tname = team["name"].as_str().unwrap_or("Slack").to_string();
    let url = team["url"].as_str().unwrap_or("").to_string();
    let mut chans = vec![];
    let mut cursor = String::new();
    for _ in 0..10 {
        let mut q = vec![("types", "public_channel,private_channel,mpim,im"), ("exclude_archived", "true"), ("limit", "200")];
        if !cursor.is_empty() {
            q.push(("cursor", cursor.as_str()));
        }
        let j = api(app, account, "users.conversations", &q, None).await?;
        chans.extend(j["channels"].as_array().cloned().unwrap_or_default());
        cursor = j["response_metadata"]["next_cursor"].as_str().unwrap_or("").to_string();
        if cursor.is_empty() {
            break;
        }
    }
    let prev: HashMap<String, Value> = old.into_iter().filter_map(|c| Some((c["name"].as_str()?.to_string(), c))).collect();
    let dm_users: Vec<String> = chans.iter().filter(|c| c["is_im"] == true).filter_map(|c| c["user"].as_str().map(String::from)).collect();
    let n = names(app, account, &dm_users).await;
    let mut list: Vec<Value> = chans
        .iter()
        .filter(|c| c["is_im"] != true || c["is_user_deleted"] != true)
        .filter_map(|c| {
            let id = c["id"].as_str()?.to_string();
            let k = kind(c);
            let others: Vec<String> = match k {
                "DIRECT_MESSAGE" => c["user"].as_str().map(|u| vec![n.get(u).cloned().unwrap_or_else(|| u.to_string())]).unwrap_or_default(),
                "GROUP_CHAT" => mpim_handles(c["name"].as_str().unwrap_or("")),
                _ => vec![],
            };
            let title = match k {
                "SPACE" => format!("#{}", c["name"].as_str().unwrap_or(&id)),
                _ if others.is_empty() => "Direct message".into(),
                _ if others.len() > 3 => format!("{}, {} +{}", others[0], others[1], others.len() - 2),
                _ => others.join(", "),
            };
            let mut e = prev.get(&id).cloned().unwrap_or_else(|| json!({ "unread": false }));
            e["source"] = json!("slack");
            e["account"] = json!(account);
            e["accountName"] = json!(tname);
            e["name"] = json!(id);
            e["kind"] = json!(k);
            e["title"] = json!(title);
            e["others"] = json!(others);
            e["link"] = json!(format!("https://app.slack.com/client/{}/{}", team_of(account), id));
            if !url.is_empty() {
                e["web"] = json!(url);
            }
            Some(e)
        })
        .collect();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let me = team["user"].as_str().unwrap_or("").to_string();
    // The first sync of a workspace checks more, so the list fills quickly.
    let budget = if prev.is_empty() { BUDGET * 2 } else { BUDGET };
    for id in pick(&list, budget) {
        let info = match api(app, account, "conversations.info", &[("channel", id.as_str())], None).await {
            Ok(j) => j,
            Err(e) if e.starts_with(OFF) => return Err(e),
            Err(_) => continue,
        };
        let h = match api(app, account, "conversations.history", &[("channel", id.as_str()), ("limit", "1")], None).await {
            Ok(j) => j,
            Err(e) if e.starts_with(OFF) => return Err(e),
            Err(_) => continue,
        };
        let m = h["messages"][0].clone();
        let latest = m["ts"].as_str().unwrap_or("").to_string();
        let last_read = info["channel"]["last_read"].as_str().unwrap_or("0").to_string();
        let who = m["user"].as_str().map(String::from);
        let wn = match &who { Some(u) => names(app, account, std::slice::from_ref(u)).await, None => HashMap::new() };
        let Some(e) = list.iter_mut().find(|c| c["name"] == id.as_str()) else { continue };
        e["checked"] = json!(now);
        if latest.is_empty() {
            continue;
        }
        e["latest"] = json!(latest);
        e["active"] = json!(ts_ms(&latest));
        e["read"] = json!(ts_ms(&last_read));
        let mine = who.as_deref() == Some(me.as_str());
        e["unread"] = json!(!mine && ts_ms(&latest) > ts_ms(&last_read));
        e["from"] = json!(if mine { "You".to_string() } else { who.as_ref().and_then(|u| wn.get(u).cloned()).or_else(|| m["username"].as_str().map(String::from)).unwrap_or_default() });
        let text = plain(m["text"].as_str().unwrap_or(""), &wn);
        let files = m["files"].as_array().map(|f| f.len()).unwrap_or(0);
        e["preview"] = json!(if !text.trim().is_empty() { short_text(&text, 140) } else if files > 0 { format!("[{files} file{}]", if files == 1 { "" } else { "s" }) } else { String::new() });
    }
    // Entries with no message yet stay stored (so they are not checked again first),
    // but chat::list hides them.
    let changed = {
        let strip = |v: &[Value]| v.iter().map(|c| { let mut c = c.clone(); c.as_object_mut().map(|o| o.remove("checked")); c }).collect::<Vec<_>>();
        let before: Vec<Value> = app.store.kv_get(&key).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        strip(&before) != strip(&list)
    };
    app.store.kv_set(&key, &Value::Array(list).to_string());
    Ok(changed)
}

/// Accounts of all connected workspaces.
pub fn accounts(app: &App) -> Vec<String> {
    teams(app).iter().filter_map(|t| t["id"].as_str().map(|id| format!("{PREFIX}{id}"))).collect()
}

/// Status rows for the UI, in the same shape as Google Chat's.
pub fn status(app: &App) -> Vec<Value> {
    teams(app)
        .iter()
        .map(|t| {
            let acct = format!("{PREFIX}{}", t["id"].as_str().unwrap_or(""));
            json!({ "email": acct, "name": t["name"], "slack": true, "chat": true, "send": true, "full": true, "error": app.store.kv_get(&format!("chat_err:{acct}")) })
        })
        .collect()
}

fn check_channel(c: &str) -> Res<()> {
    if c.is_empty() || c.len() > 20 || !c.chars().all(|x| x.is_ascii_alphanumeric()) { Err("Bad channel".into()) } else { Ok(()) }
}

/// The newest 50 messages, oldest first. Not stored on disk.
pub async fn messages(app: &App, account: &str, channel: &str) -> Res<Vec<Value>> {
    known(app, account)?;
    check_channel(channel)?;
    let me = me(app, account);
    let j = api(app, account, "conversations.history", &[("channel", channel), ("limit", "50")], None).await?;
    let msgs = j["messages"].as_array().cloned().unwrap_or_default();
    let mut ids: Vec<String> = msgs.iter().filter_map(|m| m["user"].as_str().map(String::from)).collect();
    for m in &msgs {
        let t = m["text"].as_str().unwrap_or("");
        for part in t.split("<@").skip(1) {
            if let Some(id) = part.split(['>', '|']).next() {
                ids.push(id.to_string());
            }
        }
    }
    ids.sort();
    ids.dedup();
    let n = names(app, account, &ids).await;
    let mut out: Vec<Value> = msgs
        .iter()
        .filter(|m| !matches!(m["subtype"].as_str(), Some("channel_join" | "channel_leave" | "group_join" | "group_leave")))
        .map(|m| {
            let u = m["user"].as_str().unwrap_or("");
            let mine = !u.is_empty() && u == me;
            let from = if mine { "You".to_string() } else if let Some(x) = n.get(u) { x.clone() } else { m["username"].as_str().or(m["bot_profile"]["name"].as_str()).unwrap_or("App").to_string() };
            json!({
                "id": m["ts"],
                "from": from,
                "mine": mine,
                "time": m["ts"].as_str().and_then(ts_ms),
                "text": plain(m["text"].as_str().unwrap_or(""), &n),
                "attachments": m["files"].as_array().into_iter().flatten().map(|f| f["name"].clone()).collect::<Vec<_>>(),
                "thread": m["thread_ts"].as_str().or(m["ts"].as_str()),
                "edited": m["edited"].is_object(),
            })
        })
        .collect();
    out.reverse();
    Ok(out)
}

/// Send one message the user typed and sent. `thread` is a thread ts.
pub async fn send(app: &App, account: &str, channel: &str, text: &str, thread: Option<&str>) -> Res<Value> {
    known(app, account)?;
    check_channel(channel)?;
    let t = text.trim_end();
    if t.trim().is_empty() {
        return Err("Write a message first.".into());
    }
    let mut body = json!({ "channel": channel, "text": t });
    if let Some(th) = thread.filter(|th| ts_ms(th).is_some()) {
        body["thread_ts"] = json!(th);
    }
    let r = api(app, account, "chat.postMessage", &[], Some(&body)).await?;
    Ok(json!({ "id": r["ts"], "thread": r["message"]["thread_ts"] }))
}

/// Mark read (up to the newest message) or unread (the newest message stays unread).
pub async fn mark_read(app: &App, account: &str, channel: &str, read: bool) -> Res<()> {
    known(app, account)?;
    check_channel(channel)?;
    let key = format!("chat:{account}");
    let mut list: Vec<Value> = app.store.kv_get(&key).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let latest = list.iter().find(|c| c["name"] == channel).and_then(|c| c["latest"].as_str().map(String::from)).ok_or("No message to mark yet")?;
    let ts = if read { latest.clone() } else { ts_before(&latest).ok_or("Bad message time")? };
    api(app, account, "conversations.mark", &[], Some(&json!({ "channel": channel, "ts": ts }))).await?;
    for c in list.iter_mut().filter(|c| c["name"] == channel) {
        c["read"] = json!(ts_ms(&ts));
        c["unread"] = json!(!read);
    }
    app.store.kv_set(&key, &Value::Array(list).to_string());
    Ok(())
}

/// Open a DM or group DM with these people and send the first message. Returns the channel id.
pub async fn start(app: &App, account: &str, emails: &[String], text: &str) -> Res<String> {
    known(app, account)?;
    if emails.is_empty() || emails.len() > 8 {
        return Err("Add 1 to 8 people.".into());
    }
    let mut ids = vec![];
    for e in emails {
        let j = api(app, account, "users.lookupByEmail", &[("email", e.trim())], None).await?;
        ids.push(j["user"]["id"].as_str().ok_or("Slack did not find that person")?.to_string());
    }
    let j = api(app, account, "conversations.open", &[], Some(&json!({ "users": ids.join(",") }))).await?;
    let ch = j["channel"]["id"].as_str().ok_or("Slack did not open the chat")?.to_string();
    send(app, account, &ch, text, None).await?;
    Ok(ch)
}

/// People in the workspace whose name or address matches (users.list, cached 1 hour).
pub async fn find_people(app: &App, account: &str, q: &str) -> Res<Vec<Value>> {
    known(app, account)?;
    let q = q.trim().to_lowercase();
    if q.len() < 2 {
        return Ok(vec![]);
    }
    let team = team_of(account);
    let ck = format!("slack_people:{team}");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let cached: Option<Value> = app.store.kv_get(&ck).and_then(|s| serde_json::from_str(&s).ok()).filter(|v: &Value| now - v["at"].as_i64().unwrap_or(0) < 3600);
    let people = match cached {
        Some(v) => v["people"].as_array().cloned().unwrap_or_default(),
        None => {
            let mut all = vec![];
            let mut cursor = String::new();
            for _ in 0..10 {
                let mut qq = vec![("limit", "200")];
                if !cursor.is_empty() {
                    qq.push(("cursor", cursor.as_str()));
                }
                let j = api(app, account, "users.list", &qq, None).await?;
                for u in j["members"].as_array().into_iter().flatten() {
                    if u["deleted"] == true || u["is_bot"] == true || u["id"] == "USLACKBOT" {
                        continue;
                    }
                    if let Some(e) = u["profile"]["email"].as_str() {
                        let n = [&u["real_name"], &u["profile"]["display_name"], &u["name"]].iter().find_map(|v| v.as_str().filter(|s| !s.is_empty())).unwrap_or(e);
                        all.push(json!({ "name": n, "email": e }));
                    }
                }
                cursor = j["response_metadata"]["next_cursor"].as_str().unwrap_or("").to_string();
                if cursor.is_empty() {
                    break;
                }
            }
            app.store.kv_set(&ck, &json!({ "at": now, "people": all }).to_string());
            all
        }
    };
    Ok(people
        .into_iter()
        .filter(|p| p["name"].as_str().unwrap_or("").to_lowercase().contains(&q) || p["email"].as_str().unwrap_or("").to_lowercase().contains(&q))
        .take(8)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times() {
        assert_eq!(ts_ms("1700000000.123456"), Some(1_700_000_000_123));
        assert_eq!(ts_ms("1700000000.1"), Some(1_700_000_000_100));
        assert_eq!(ts_ms("1700000000"), Some(1_700_000_000_000));
        assert_eq!(ts_ms("x"), None);
        assert_eq!(ts_before("1700000000.000100").as_deref(), Some("1700000000.000099"));
        assert_eq!(ts_before("1700000000.000000").as_deref(), Some("1699999999.999999"));
    }

    #[test]
    fn kinds_and_handles() {
        assert_eq!(kind(&json!({ "is_im": true })), "DIRECT_MESSAGE");
        assert_eq!(kind(&json!({ "is_mpim": true })), "GROUP_CHAT");
        assert_eq!(kind(&json!({ "is_channel": true })), "SPACE");
        assert_eq!(mpim_handles("mpdm-ann--bob--cy-1"), vec!["ann", "bob", "cy"]);
        assert!(is_slack("slack:T1") && !is_slack("a@x.com"));
    }

    #[test]
    fn markup() {
        let mut n = HashMap::new();
        n.insert("U1".to_string(), "Ann".to_string());
        assert_eq!(plain("hi <@U1> see <#C9|ops>", &n), "hi @Ann see #ops");
        assert_eq!(plain("<https://x.test|docs> and <https://y.test>", &n), "docs (https://x.test) and https://y.test");
        assert_eq!(plain("<mailto:a@x.com|a@x.com> &lt;b&gt; &amp;", &n), "a@x.com <b> &");
        assert_eq!(plain("<!here> ok", &n), "@here ok");
        assert_eq!(plain("a < b", &n), "a < b");
    }

    #[test]
    fn picks_and_errors() {
        let l = vec![
            json!({ "name": "C1", "kind": "SPACE", "checked": 5 }),
            json!({ "name": "D1", "kind": "DIRECT_MESSAGE", "checked": 9 }),
            json!({ "name": "C2", "kind": "SPACE" }),
        ];
        assert_eq!(pick(&l, 2), vec!["C2", "D1"]);
        assert!(error_text("slack:T1", "invalid_auth").starts_with("slack-off:slack:T1:"));
        assert!(error_text("slack:T1", "missing_scope").contains("reinstall"));
        assert_eq!(short_text("a\n b", 10), "a b");
    }
}
