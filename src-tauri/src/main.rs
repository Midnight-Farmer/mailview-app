// Mailview: a local Gmail multi-inbox. Rust core, system web view for the UI.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod attach;
mod attcache;
mod calendar;
mod chat;
mod cli;
mod extras;
mod selftest;
mod features;
mod gmail;
mod grammar;
mod ics;
mod mail;
mod mcp;
mod mime;
mod nethost;
mod remote;
mod slack;
mod sort;
mod standby;
mod store;
#[cfg(feature = "testkit")]
mod testkit;
mod zoom;

#[cfg(feature = "testkit")]
use testkit::{home, http, Http};
#[cfg(not(feature = "testkit"))]
use reqwest::Client as Http;
#[cfg(not(feature = "testkit"))]
fn http(builder: reqwest::ClientBuilder) -> reqwest::Result<Http> {
    builder.build()
}

use futures::stream::{self, StreamExt};
use gmail::{b64url, b64url_decode, kc_del, kc_set, open_url, Gmail, Res, CAL_SCOPE, KC_SERVICE, SCOPE};
use mail::{addresses, header, row_from_meta, thread_full, ThreadRow};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::Store;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

const META: &str = "format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=To&metadataHeaders=Date&metadataHeaders=Cc&metadataHeaders=List-Unsubscribe";
const COLORS: [&str; 6] = ["#637863", "#833F27", "#4A5D7A", "#85601C", "#6B675F", "#7A4A6B"];

#[derive(Serialize, Deserialize, Clone)]
pub struct Account {
    pub email: String,
    pub color: String,
}

pub struct App {
    pub gmail: Gmail,
    pub store: Store,
    /// Send-as addresses and signatures per account, with the time they were read.
    send_as: Mutex<HashMap<String, (i64, Vec<SendAs>)>>,
    /// account -> label name -> label id
    pub labels: Mutex<HashMap<String, HashMap<String, String>>>,
    /// account -> thread id -> consecutive fetch failures that were not a quota wait
    fetch_fails: Mutex<HashMap<String, HashMap<String, u32>>>,
    /// (account, thread id) -> (history id, background reads that gave no usable body)
    body_fails: Mutex<HashMap<(String, String), (String, u32)>>,
    pub wake: Notify,
    pub send_wake: Notify,
    pub handle: Handle,
}
type S<'a> = State<'a, Arc<App>>;

#[derive(Clone)]
pub enum Handle {
    Desktop(tauri::AppHandle),
    Headless(Arc<dyn tauri::Assets<tauri::Wry>>),
}

impl Handle {
    fn emit(&self, name: &str, payload: impl Serialize) -> tauri::Result<()> {
        remote::emit(name, &payload);
        match self {
            Self::Desktop(h) => h.emit(name, &payload),
            Self::Headless(_) => Ok(()),
        }
    }

    fn desktop(&self) -> Result<&tauri::AppHandle, &'static str> {
        match self {
            Self::Desktop(h) => Ok(h),
            Self::Headless(_) => Err("Mailview has no window open on this Mac."),
        }
    }

    fn show(&self) {
        if let Self::Desktop(h) = self {
            if let Some(w) = h.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
    }

    fn notify(&self, title: &str, body: &str) {
        use tauri_plugin_notification::NotificationExt;
        if let Self::Desktop(h) = self {
            let _ = h.notification().builder().title(title).body(body).show();
        }
    }

    fn badge(&self, count: impl FnOnce() -> i64) {
        if let Self::Desktop(h) = self {
            if let Some(w) = h.get_webview_window("main") {
                let n = count();
                let _ = w.set_badge_count(if n > 0 { Some(n) } else { None });
            }
        }
    }

    fn assets<T: Default>(&self) -> HashMap<String, T> {
        let collect = |iter: Box<tauri::utils::assets::AssetsIter<'_>>| {
            iter.map(|(key, _)| (key.trim_start_matches('/').to_owned(), T::default())).collect()
        };
        match self {
            Self::Desktop(h) => collect(h.asset_resolver().iter()),
            Self::Headless(assets) => collect(assets.iter()),
        }
    }

    fn asset(&self, path: &str) -> Option<(Vec<u8>, String)> {
        match self {
            Self::Desktop(h) => {
                let a = h.asset_resolver().get(path.to_owned())?;
                Some((a.bytes, a.mime_type))
            }
            Self::Headless(assets) => {
                let bytes = assets.get(&path.into())?.into_owned();
                let mime = tauri::utils::mime_type::MimeType::parse(&bytes, path);
                Some((bytes, mime))
            }
        }
    }
}

impl App {
    /// Settings changed: read signatures again on the next send.
    pub fn clear_send_as(&self) {
        self.send_as.lock().unwrap().clear();
    }
}

pub fn now_ms() -> i64 {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    #[cfg(feature = "testkit")]
    let ms = ms.saturating_add(testkit::clock_offset());
    ms
}

#[cfg(not(feature = "testkit"))]
fn home() -> std::path::PathBuf {
    std::env::var_os("HOME").unwrap_or_default().into()
}

/// Same folder Tauri uses for app data; the MCP bridge needs it without Tauri.
pub fn data_dir() -> std::path::PathBuf {
    let home = home();
    if cfg!(feature = "testkit") {
        home.join("data")
    } else if cfg!(target_os = "macos") {
        home.join("Library/Application Support/com.dawsonschrader.mailview")
    } else {
        std::env::var("XDG_DATA_HOME").map(std::path::PathBuf::from).unwrap_or_else(|_| home.join(".local/share")).join("com.dawsonschrader.mailview")
    }
}

fn conf_dir() -> std::path::PathBuf {
    home().join(".config/mailview")
}
static ACCOUNT_WRITE: Mutex<()> = Mutex::new(());

/// Background passes skip work when the list is unavailable. Never use this for edits.
pub fn accounts() -> Vec<Account> {
    get_accounts().unwrap_or_else(|e| {
        eprintln!("{e}");
        Vec::new()
    })
}
pub fn config() -> Value {
    std::fs::read_to_string(conf_dir().join("config.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null)
}
pub fn known(email: &str) -> Res<()> {
    if get_accounts()?.iter().any(|a| a.email == email) { Ok(()) } else { Err("Unknown account".into()) }
}

// ---------------- sync ----------------

/// The row, plus the From header of the newest message (for notifications and block).
async fn fetch_meta(app: &App, account: &str, id: &str, bg: bool) -> Option<Option<(ThreadRow, String)>> {
    match app.gmail.get_as(account, &format!("/threads/{id}?{META}"), bg).await {
        Ok(t) => {
            note_contacts(app, &t);
            let from = t["messages"].as_array().and_then(|l| l.last()).map(|m| header(&m["payload"]["headers"], "From").to_string()).unwrap_or_default();
            match row_from_meta(account, &t) {
                // Not written: a failure, so the sync point waits for it.
                Some(row) if !app.store.upsert(&row, &t) => None,
                row => Some(row.map(|r| (r, from))),
            }
        }
        Err(e) if e.status == 404 => Some(None),
        Err(_) => None,
    }
}

/// Remember the people in these messages for address suggestions.
fn note_contacts(app: &App, t: &Value) {
    for m in t["messages"].as_array().into_iter().flatten() {
        let h = &m["payload"]["headers"];
        let when = m["internalDate"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0);
        let mut list = addresses(header(h, "From"));
        // People you write to count most.
        if m["labelIds"].as_array().map(|l| l.iter().any(|x| x == "SENT")).unwrap_or(false) {
            // People you have written to. The 3x weight below is only for suggestions, not this.
            let sent: Vec<String> = addresses(header(h, "To")).into_iter().chain(addresses(header(h, "Cc"))).map(|(_, e)| e).collect();
            app.store.note_sent(&sent);
            for _ in 0..3 {
                list.extend(addresses(header(h, "To")));
                list.extend(addresses(header(h, "Cc")));
            }
        }
        app.store.add_contacts(&list, when);
    }
}

/// Threads written to the cache, and ids whose fetch failed (quota or network). A 404 is not a failure.
pub struct Refreshed {
    pub rows: Vec<(ThreadRow, String)>,
    pub failed: Vec<String>,
}

/// Fetch metadata for many threads (6 at a time) and write it to the cache.
pub async fn refresh_threads(app: &App, account: &str, ids: Vec<String>, bg: bool) -> Refreshed {
    let results: Vec<_> = stream::iter(ids)
        .map(|id| async move {
            let r = fetch_meta(app, account, &id, bg).await;
            (id, r)
        })
        .buffer_unordered(6)
        .collect()
        .await;
    let mut rows = vec![];
    let mut failed = vec![];
    for (id, r) in results {
        match r {
            Some(Some(row)) => rows.push(row),
            Some(None) => {
                attcache::drop_thread(app, account, &id); // 404: local files only, Gmail is already gone
                if !app.store.delete(account, &id) {
                    failed.push(id);
                }
            }
            None => failed.push(id),                      // transient: the caller must not skip this id
        }
    }
    Refreshed { rows, failed }
}

/// History id to store after a refresh. Failed ids keep `start` so the next pass retries them.
/// No point yet and a failure: leave it unset. The next pass is a full sync, which skips what already landed.
/// `failed` is the already-filtered list: an id that has failed too many times in a row is left out.
pub fn sync_point_after(start: &str, latest: &str, failed: &[String]) -> Option<String> {
    if failed.is_empty() {
        Some(latest.to_string())
    } else if start.is_empty() {
        None
    } else {
        Some(start.to_string())
    }
}

/// How many non-quota failures in a row before one thread stops holding the sync point.
const FETCH_FAIL_CAP: u32 = 3;

/// Counts after one pass, the ids that still hold the point, and the ids that just hit the cap.
#[derive(Debug, PartialEq, Eq)]
pub struct FailCap {
    pub counts: HashMap<String, u32>,
    pub hold: Vec<String>,
    pub give_up: Vec<String>,
}

/// A miss in one label pass does not count if another pass wrote the thread.
pub fn failures_after(failed: &[String], succeeded: &[String]) -> Vec<String> {
    let ok: HashSet<&str> = succeeded.iter().map(String::as_str).collect();
    let mut out = vec![];
    let mut seen = HashSet::new();
    for id in failed {
        if ok.contains(id.as_str()) || !seen.insert(id.clone()) {
            continue;
        }
        out.push(id.clone());
    }
    out
}

/// One pass of fetches. `failed` did not land; every other id in `requested` succeeded and its count is cleared.
/// A cooling pass (quota) does not add to the counts: those misses must keep retrying.
/// An id that has failed `cap` times in a row is left out of `hold` and listed in `give_up` once.
pub fn apply_fail_cap(counts: &HashMap<String, u32>, requested: &[String], failed: &[String], cooling: bool, cap: u32) -> FailCap {
    let bad: HashSet<&str> = failed.iter().map(String::as_str).collect();
    let mut next = counts.clone();
    for id in requested {
        if !bad.contains(id.as_str()) {
            next.remove(id);
        }
    }
    if cooling {
        return FailCap { counts: next, hold: failed.to_vec(), give_up: vec![] };
    }
    let mut hold = vec![];
    let mut give_up = vec![];
    let mut seen = HashSet::new();
    for id in failed {
        if !seen.insert(id.as_str()) {
            continue;
        }
        let prev = next.get(id).copied().unwrap_or(0);
        if prev >= cap {
            next.insert(id.clone(), cap);
            continue;
        }
        let n = prev + 1;
        if n >= cap {
            next.insert(id.clone(), cap);
            give_up.push(id.clone());
        } else {
            next.insert(id.clone(), n);
            hold.push(id.clone());
        }
    }
    FailCap { counts: next, hold, give_up }
}

/// Filter this pass's failures, remember the streak, and say once when a thread is given up.
fn hold_failed(app: &App, account: &str, requested: &[String], failed: &[String]) -> Vec<String> {
    let cooling = app.gmail.cooling(account);
    let mut all = app.fetch_fails.lock().unwrap();
    let prev = all.get(account).cloned().unwrap_or_default();
    let cap = apply_fail_cap(&prev, requested, failed, cooling, FETCH_FAIL_CAP);
    all.insert(account.to_string(), cap.counts);
    drop(all);
    if !cap.give_up.is_empty() {
        for id in &cap.give_up {
            eprintln!("mailview: {account}: gave up on thread {id} after {FETCH_FAIL_CAP} failed fetches");
        }
        let n = cap.give_up.len();
        let s = if n == 1 { "" } else { "s" };
        let _ = app.handle.emit("notice", json!({ "message": format!("Could not refresh {n} conversation{s} after {FETCH_FAIL_CAP} tries. Later mail will still sync.") }));
    }
    cap.hold
}

/// A cached body is still good when the row has no history id, or the two ids match.
pub fn body_is_current(row_history: &str, body_history: &str) -> bool {
    row_history.is_empty() || row_history == body_history
}

/// Cached thread body, or None when the row has moved on (a reply or a change elsewhere).
pub fn current_body(app: &App, account: &str, id: &str) -> Option<Value> {
    let raw = app.store.body(account, id)?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let row_h = app.store.get(account, id).map(|r| r.history_id).unwrap_or_default();
    let body_h = v["historyId"].as_str().unwrap_or("");
    if body_is_current(&row_h, body_h) { Some(v) } else { None }
}

async fn list_ids(app: &App, account: &str, query: &str, pages: usize, bg: bool) -> Result<(Vec<(String, String)>, bool), String> {
    let mut out = vec![];
    let mut token = String::new();
    for _ in 0..pages {
        let mut p = format!("/threads?maxResults=100&{query}");
        if !token.is_empty() {
            p.push_str(&format!("&pageToken={token}"));
        }
        let j = app.gmail.get_as(account, &p, bg).await?;
        for t in j["threads"].as_array().into_iter().flatten() {
            out.push((t["id"].as_str().unwrap_or("").to_string(), t["historyId"].as_str().unwrap_or("").to_string()));
        }
        match j["nextPageToken"].as_str() {
            Some(t) => token = t.to_string(),
            None => return Ok((out, true)),
        }
    }
    Ok((out, false))
}

fn stale(app: &App, account: &str, listed: &[(String, String)]) -> Vec<String> {
    listed
        .iter()
        .filter(|(id, h)| app.store.get(account, id).map(|r| &r.history_id != h).unwrap_or(true))
        .map(|(id, _)| id.clone())
        .collect()
}

/// First sync, or when the history point is too old.
async fn full_sync(app: &App, account: &str) -> Res<bool> {
    let prof = app.gmail.get_bg(account, "/profile").await?;
    let hist = prof["historyId"].as_str().unwrap_or("").to_string();
    let mut changed = false;
    let mut failed: Vec<String> = vec![];
    let mut landed: Vec<String> = vec![];
    let mut tried: Vec<String> = vec![];
    for (label, pages) in [("INBOX", 2), ("STARRED", 1), ("SENT", 1)] {
        let (listed, complete) = list_ids(app, account, &format!("labelIds={label}"), pages, true).await?;
        let mut need = stale(app, account, &listed);
        // Cached threads that lost this label somewhere else (for example, archived on the phone).
        let seen: HashSet<&String> = listed.iter().map(|(id, _)| id).collect();
        let oldest = listed.iter().filter_map(|(id, _)| app.store.get(account, id)).map(|r| r.date).min().unwrap_or(0);
        for (id, date) in app.store.ids_with_label(account, label) {
            if !seen.contains(&id) && (complete || date >= oldest) && !need.contains(&id) {
                need.push(id);
            }
        }
        changed |= !need.is_empty();
        tried.extend(need.iter().cloned());
        let got = refresh_threads(app, account, need, true).await;
        failed.extend(got.failed);
        landed.extend(got.rows.iter().map(|(row, _)| row.id.clone()));
        let _ = app.handle.emit("changed", account);
    }
    let start = app.store.sync_point(account).unwrap_or_default();
    // A thread that failed under one label and landed under another is not a failure.
    let failed = failures_after(&failed, &landed);
    let hold = hold_failed(app, account, &tried, &failed);
    if let Some(point) = sync_point_after(&start, &hist, &hold) {
        app.store.set_sync_point(account, &point);
    }
    Ok(changed)
}

/// Apply what changed since the last sync point (2 quota units per call).
async fn incremental(app: &Arc<App>, account: &str) -> Res<bool> {
    let Some(start) = app.store.sync_point(account) else { return full_sync(app, account).await };
    let mut seen = HashSet::new();
    let mut ids = vec![];
    let mut token = String::new();
    let mut latest = start.clone();
    // Read before Gmail's list: a change that lands later is not in that list.
    let mut own = app.store.own_labels(account, None);
    loop {
        let mut p = format!("/history?startHistoryId={start}&maxResults=500");
        if !token.is_empty() {
            p.push_str(&format!("&pageToken={token}"));
        }
        let j = match app.gmail.get_bg(account, &p).await {
            Ok(j) => j,
            Err(e) if e.status == 404 => return full_sync(app, account).await,
            Err(e) => return Err(e.message),
        };
        for h in j["history"].as_array().into_iter().flatten() {
            for m in h["messages"].as_array().into_iter().flatten() {
                if let Some(t) = m["threadId"].as_str() {
                    if seen.insert(t.to_string()) {
                        ids.push(t.to_string());
                    }
                }
            }
        }
        if !own.is_empty() {
            for (version, thread, label, added) in extras::label_events(&j)? {
                for o in own.iter_mut().filter(|o| o.id == thread && o.label == label && Some(o.added) == added) {
                    o.history = Some(version as i64);
                }
            }
        }
        if let Some(h) = j["historyId"].as_str() {
            latest = h.to_string();
        }
        match j["nextPageToken"].as_str() {
            Some(t) => token = t.into(),
            None => break,
        }
    }
    own.retain(|o| o.history != Some(0));
    app.store.own_labels_seen(account, &own);
    let changed = !ids.is_empty();
    let before: HashMap<String, i64> = seen.into_iter().filter_map(|id| {
        let r = app.store.get(account, &id)?;
        r.labels.iter().any(|l| l == "UNREAD" || l == "INBOX").then_some((id, r.date))
    }).collect();
    let requested = ids.clone();
    let got = refresh_threads(app, account, ids, true).await;
    // A failed fetch must not move the point, unless that thread has already failed the cap.
    let hold = hold_failed(app, account, &requested, &got.failed);
    if let Some(point) = sync_point_after(&start, &latest, &hold) {
        app.store.set_sync_point(account, &point);
    }
    let arrived: Vec<(ThreadRow, String)> = got
        .rows
        .into_iter()
        .filter(|(r, _)| {
            let l = |x: &str| r.labels.iter().any(|y| y == x);
            l("INBOX") && l("UNREAD") && !l(extras::LAST_SENT) && r.date > before.get(&r.id).copied().unwrap_or(0) && r.date > now_ms() - 3 * 86_400_000
        })
        .collect();
    let sort_these = arrived.clone();
    extras::on_arrivals(app, account, arrived).await;
    // Sorting is its own task. The sync loop does not wait on the model.
    sort::spawn_on_new_mail(app.clone(), account.to_string(), sort_these);
    Ok(changed)
}

pub async fn fetch_body(app: &App, account: &str, id: &str, bg: bool) -> Res<Value> {
    gmail::check_id(id)?;
    let t = app.gmail.get_as(account, &format!("/threads/{id}?format=full"), bg).await?;
    let full = thread_full(account, &t);
    let h = t["historyId"].as_str().unwrap_or("");
    note_contacts(app, &t);
    if let Some(row) = row_from_meta(account, &t) {
        app.store.upsert(&row, &t);
    }
    let mut text = String::new();
    let mut people = String::new();
    for m in full["messages"].as_array().into_iter().flatten() {
        for k in ["from", "to", "cc"] {
            people.push_str(m[k].as_str().unwrap_or(""));
            people.push(' ');
        }
        if text.len() < 60_000 {
            text.push_str(m["text"].as_str().unwrap_or(""));
            text.push('\n');
        }
    }
    app.store.put_body(account, id, h, &full.to_string(), &text, &people);
    Ok(full)
}

/// Gmail answered this often with no usable body: ask again only after the thread changes.
pub fn gave_up_body(app: &App, account: &str, id: &str, history: &str) -> bool {
    app.body_fails.lock().unwrap().get(&(account.to_string(), id.to_string()))
        .is_some_and(|(h, n)| h == history && *n >= FETCH_FAIL_CAP)
}

/// Read a body before anyone opens the thread.
pub async fn warm_body(app: &App, account: &str, id: &str, history: &str) -> Res<Value> {
    let result = fetch_body(app, account, id, true).await;
    let failed = match &result {
        Ok(_) => !app.store.has_body(account, id),
        // No connection, a Gmail outage or a lost sign-in says nothing about this thread.
        Err(e) => e.strip_prefix(&format!("Gmail ({account}): ")).is_some_and(|s| s.starts_with("404")),
    };
    if failed {
        let mut all = app.body_fails.lock().unwrap();
        let seen = all.entry((account.to_string(), id.to_string())).or_default();
        let n = if seen.0 == history { seen.1 } else { 0 };
        *seen = (history.to_string(), n + 1);
    }
    result
}

/// Newest inbox bodies kept ready at once, and the total that the core gets by itself.
const WARM_NEWEST: i64 = 40;
const WARM_TOTAL: i64 = 500;
/// Older bodies in one pass: slow, so that new mail does not wait for quota.
const WARM_OLDER: usize = 10;

/// Keep the newest inbox threads ready to open with no wait. Then go on to older ones for search.
async fn prefetch(app: &App, account: &str) {
    let missing = |window| {
        let mut rows = app.store.need_body(account, window);
        rows.retain(|(id, history)| !gave_up_body(app, account, id, history));
        rows
    };
    let mut rows = missing(WARM_NEWEST);
    if rows.is_empty() {
        rows = missing(WARM_TOTAL);
        rows.truncate(WARM_OLDER);
    }
    stream::iter(rows)
        .for_each_concurrent(4, |(id, history)| async move {
            let _ = warm_body(app, account, &id, &history).await;
        })
        .await;
}

async fn sync_loop(app: Arc<App>) {
    // Body warm-up runs beside the loop so a slow account cannot hold the next sync.
    let mut prefetch_job: Option<tokio::task::JoinHandle<()>> = None;
    let mut att_job: Option<tokio::task::JoinHandle<()>> = None;
    loop {
        // Each account syncs at once and tells the UI as soon as it finishes.
        let jobs = accounts().into_iter().filter(|a| !app.gmail.cooling(&a.email)).map(|a| {
            let app = app.clone();
            let email = a.email;
            async move {
                match incremental(&app, &email).await {
                    Ok(changed) => {
                        if changed {
                            let _ = app.handle.emit("changed", &email);
                        }
                        let _ = app.handle.emit("status", json!({ "account": email, "ok": true }));
                    }
                    Err(e) => {
                        let _ = app.handle.emit("status", json!({ "account": email, "ok": false, "message": e }));
                    }
                }
            }
        });
        futures::future::join_all(jobs).await;
        let prefetch_busy = match &prefetch_job {
            Some(j) => !j.is_finished(),
            None => false,
        };
        if !prefetch_busy {
            // Overlaps the next sync. An older history id cannot replace a newer row or body.
            let app = app.clone();
            prefetch_job = Some(tokio::spawn(async move {
                for a in accounts() {
                    if app.gmail.cooling(&a.email) {
                        continue;
                    }
                    prefetch(&app, &a.email).await;
                }
            }));
        }
        let att_busy = att_job.as_ref().is_some_and(|j| !j.is_finished());
        if !att_busy && attcache::enabled() {
            // Beside sync, one run at a time. Does not wait. A paired Mac never starts this.
            let app = app.clone();
            att_job = Some(tokio::spawn(async move {
                attcache::prefetch(&app).await;
            }));
        }
        extras::update_badge(&app);
        extras::flush_ops(&app).await;
        extras::mark_sent_once(&app).await;
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(20)) => {},
            _ = app.wake.notified() => {},
        }
    }
}

// ---------------- commands ----------------

#[tauri::command]
fn get_accounts() -> Res<Vec<Account>> {
    extras::read_list(&conf_dir().join("accounts.json"))
}

#[tauri::command]
fn sync_now(app: S) {
    app.wake.notify_one();
}

/// Inbox, starred and sent answer from the local cache at once. Search and
/// the other views ask Gmail, then cache what comes back.
#[tauri::command]
async fn list(app: S<'_>, view: String, account: String, q: String) -> Res<Vec<ThreadRow>> {
    list_rows(app.inner(), &view, &account, &q).await
}

pub fn account_list(account: &str) -> Res<Vec<String>> {
    if account == "all" || account.is_empty() {
        Ok(get_accounts()?.into_iter().map(|a| a.email).collect())
    } else {
        known(account)?;
        Ok(vec![account.to_string()])
    }
}

pub async fn list_rows(app: &Arc<App>, view: &str, account: &str, q: &str) -> Res<Vec<ThreadRow>> {
    let (view, q) = (view.to_string(), q.to_string());
    let accts: Vec<String> = if account == "all" {
        get_accounts()?.into_iter().map(|a| a.email).collect()
    } else {
        known(account)?;
        vec![account.to_string()]
    };
    if q.is_empty() && view == "waiting" {
        return Ok(extras::waiting(app, &accts, extras::waiting_days()));
    }
    if q.is_empty() && view == "snoozed" {
        let mut rows: Vec<ThreadRow> = app
            .store
            .snoozes()
            .into_iter()
            .filter(|(a, ..)| accts.contains(a))
            .filter_map(|(a, id, until, _)| app.store.get(&a, &id).map(|mut r| { r.date = until; r }))
            .collect();
        rows.sort_by_key(|r| r.date);
        return Ok(rows);
    }
    let label = match view.as_str() {
        "inbox" => Some("INBOX"),
        "starred" => Some("STARRED"),
        "sent" => Some("SENT"),
        _ => None,
    };
    if q.is_empty() {
        if let Some(l) = label {
            // The inbox is a to-do list, so old mail in it must show. One answer still has to load on a slow phone line.
            // Starred and Sent are history: search finds the rest.
            return Ok(app.store.list(l, &accts, if l == "INBOX" { 3000 } else { 500 }));
        }
    }
    let query = if !q.is_empty() {
        q
    } else {
        match view.as_str() {
            "done" => "-in:inbox -in:spam -in:trash".into(),
            "drafts" => "in:drafts".into(),
            v if v.starts_with("label:") => format!("label:\"{}\"", &v[6..]),
            _ => String::new(),
        }
    };
    let app = app.clone();
    let res = futures::future::join_all(accts.iter().map(|a| {
        let app = app.clone();
        let query = query.clone();
        async move {
            let (listed, _) = list_ids(&app, a, &format!("q={}", urlencoding::encode(&query)), 1, false).await?;
            refresh_threads(&app, a, stale(&app, a, &listed), false).await;
            Ok::<_, String>(listed.iter().filter_map(|(id, _)| app.store.get(a, id)).collect::<Vec<_>>())
        }
    }))
    .await;
    let mut rows: Vec<ThreadRow> = vec![];
    let mut errors = vec![];
    for r in res {
        match r {
            Ok(v) => rows.extend(v),
            Err(e) => errors.push(e),
        }
    }
    if rows.is_empty() && !errors.is_empty() {
        return Err(errors.join("; "));
    }
    rows.sort_by(|a, b| b.date.cmp(&a.date));
    if view == "drafts" { app.store.mark_draft_writers(&mut rows); }
    Ok(rows)
}

#[tauri::command]
async fn thread(app: S<'_>, account: String, id: String) -> Res<Value> {
    gmail::check_id(&id)?;
    known(&account)?;
    if let Some(v) = current_body(&app, &account, &id) {
        return Ok(v);
    }
    fetch_body(&app, &account, &id, false).await
}

/// Warm the cache for threads the user is about to see.
#[tauri::command]
fn prefetch_threads(app: S, items: Vec<(String, String)>) {
    let app = app.inner().clone();
    tauri::async_runtime::spawn(async move {
        stream::iter(items)
            .for_each_concurrent(3, |(a, id)| {
                let app = app.clone();
                async move {
                    if app.store.body(&a, &id).is_none() {
                        let _ = fetch_body(&app, &a, &id, true).await;
                    }
                }
            })
            .await;
    });
}

/// Labels change in the cache first, so the UI never waits on Gmail.
#[tauri::command]
async fn modify(app: S<'_>, account: String, id: String, add: Vec<String>, remove: Vec<String>, trash: Option<bool>, untrash: Option<bool>) -> Res<Vec<String>> {
    modify_thread(&app, &account, &id, add, remove, trash, untrash).await
}

pub async fn modify_thread(app: &App, account: &str, id: &str, add: Vec<String>, remove: Vec<String>, trash: Option<bool>, untrash: Option<bool>) -> Res<Vec<String>> {
    modify_inner(app, account, id, add, remove, trash, untrash, None, "").await.map(|(l, _)| l)
}

/// Same as modify_thread, but a queued change is tagged with the sort run and the given op id.
pub async fn modify_sorted(app: &App, account: &str, id: &str, add: Vec<String>, remove: Vec<String>, sort_run: &str, op_id: &str) -> Res<Option<String>> {
    modify_inner(app, account, id, add, remove, None, None, Some(sort_run), op_id).await.map(|(_, q)| q)
}

#[allow(clippy::too_many_arguments)]
async fn modify_inner(app: &App, account: &str, id: &str, add: Vec<String>, remove: Vec<String>, trash: Option<bool>, untrash: Option<bool>, sort_run: Option<&str>, op_id: &str) -> Res<(Vec<String>, Option<String>)> {
    gmail::check_id(id)?;
    let (account, id) = (account.to_string(), id.to_string());
    known(&account)?;
    let trash = trash.unwrap_or(false);
    let untrash = untrash.unwrap_or(false);
    let base = app.store.label_cursor(&account, &id);
    let mut labels = app.store.get(&account, &id).map(|r| r.labels).unwrap_or_default();
    let (add, remove) = if trash {
        (vec!["TRASH".to_string()], vec!["INBOX".to_string()])
    } else if untrash {
        (add, vec!["TRASH".to_string()])
    } else {
        (add, remove)
    };
    labels.retain(|l| !remove.contains(l));
    for a in &add {
        if !labels.contains(a) {
            labels.push(a.clone());
        }
    }
    app.store.set_labels(&account, &id, &labels);
    let modify = format!("/threads/{id}/modify");
    let mut steps = vec![(if trash { format!("/threads/{id}/trash") } else if untrash { format!("/threads/{id}/untrash") } else { modify.clone() },
        json!({ "addLabelIds": add, "removeLabelIds": remove }))];
    if untrash && !add.is_empty() { steps.push((modify, json!({ "addLabelIds": add }))); }
    // One change at a time in a conversation. A change that finds a slow one before it, or older
    // changes still waiting for Gmail, goes to disk at once.
    let turn = turn(&id).try_lock();
    let behind = turn.is_err() || extras::has_pending_ops(app, &account);
    let mut failed = None;
    if !behind {
        while let Some((path, body)) = steps.first() {
            match extras::post_labels(app, &account, path, body).await {
                Ok(_) => { steps.remove(0); }
                Err(e) => { failed = Some(e); break; }
            }
        }
    }
    let stuck = failed.is_some();
    let refused = failed.filter(|e| !extras::change_can_wait(e));
    if refused.is_some() { steps.clear(); }
    let queued = (!steps.is_empty() && sort_run.is_some()).then(|| op_id.to_string());
    extras::queue_ops(app, &account, &id, steps, base.as_deref(), sort_run.map(|run| (run, op_id)), !behind);
    drop(turn);
    if !stuck && extras::has_pending_ops(app, &account) { app.wake.notify_one(); }
    refused.map_or(Ok((labels, queued)), |e| Err(e.message))
}

/// Held while a change of this conversation is on its way to Gmail.
pub fn turn(id: &str) -> &'static tokio::sync::Mutex<()> {
    let n = id.bytes().fold(0usize, |n, b| n.wrapping_mul(31).wrapping_add(b as usize));
    &TURNS[n % TURNS.len()]
}

static TURNS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SendAs {
    pub account: String,
    pub email: String,
    pub name: String,
    pub is_default: bool,
    pub signature: String,
    pub reply_signature: String,
}

pub async fn send_as_for(app: &App, account: &str) -> Res<Vec<SendAs>> {
    // Read again after 10 minutes, so a signature changed in Gmail is used without a restart.
    if let Some((at, v)) = app.send_as.lock().unwrap().get(account) {
        if now_ms() - at < 600_000 {
            return Ok(v.clone());
        }
    }
    let j = app.gmail.get(account, "/settings/sendAs").await?;
    let reply = config()["replySignatures"].clone();
    let list: Vec<SendAs> = j["sendAs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["verificationStatus"].as_str() != Some("pending"))
        .map(|s| {
            let email = s["sendAsEmail"].as_str().unwrap_or("").to_string();
            let sig = s["signature"].as_str().unwrap_or("").to_string();
            SendAs {
                account: account.into(),
                name: display_name(
                    s["displayName"].as_str().unwrap_or(""),
                    &conf_name(&config()["displayName"], &email),
                    app.store.contact(&email).map(|c| c.0).as_deref().unwrap_or(""),
                    &email,
                ),
                is_default: s["isDefault"].as_bool().unwrap_or(false),
                reply_signature: reply[&email].as_str().map(String::from).unwrap_or_else(|| sig.clone()),
                signature: sig,
                email,
            }
        })
        .collect();
    app.send_as.lock().unwrap().insert(account.into(), (now_ms(), list.clone()));
    Ok(list)
}

/// config.json "displayName": one name for all addresses, or a map { address: name }.
fn conf_name(v: &Value, email: &str) -> String {
    v.as_str().map(String::from).or_else(|| v[email].as_str().map(String::from)).unwrap_or_default()
}

/// The name for the From line. Gmail often leaves the send-as name empty for the main
/// address, and then mail goes out as the bare address. Use, in order: the Gmail send-as
/// name, the name in config.json, the name seen most in mail headers for this address.
pub fn display_name(gmail: &str, conf: &str, seen: &str, email: &str) -> String {
    [gmail, conf, seen]
        .iter()
        .map(|n| n.trim().trim_matches('"').trim())
        .find(|n| !n.is_empty() && !n.eq_ignore_ascii_case(email) && !n.contains('@'))
        .unwrap_or("")
        .to_string()
}

#[tauri::command]
async fn send_as(app: S<'_>, account: String) -> Res<Vec<SendAs>> {
    known(&account)?;
    send_as_for(&app, &account).await
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FwdAtt {
    pub message_id: String,
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    /// Inline image of the quoted message (shown with `cid:`); None for a normal file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SendReq {
    pub account: String,
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    pub subject: String,
    pub html: String,
    pub thread_id: Option<String>,
    #[serde(default)]
    pub in_reply_to: String,
    #[serde(default)]
    pub references: String,
    #[serde(default)]
    pub forward_attachments: Vec<FwdAtt>,
    /// Bring the thread back to the inbox at this time if nobody answered.
    #[serde(default)]
    pub remind_at: Option<i64>,
    /// The Gmail draft this message came from; it is deleted after sending.
    #[serde(default)]
    pub draft_id: Option<String>,
    /// The version of that draft this mail was made from: Gmail gives each edit a new message ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_message_id: Option<String>,
    /// New files from the composer (base64) or from a Claude draft (local paths).
    #[serde(default)]
    pub uploads: Vec<extras::Upload>,
    /// UI state (plain body, reply mode) so a scheduled message can be edited again.
    #[serde(default)]
    pub meta: Value,
    /// Gmail replaces Message-ID. Keep X-Mailview-Send-Id to confirm a lost answer in Sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior: Option<Prior>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "take_tokens")]
    pub replaces: Vec<String>,
}

fn take_tokens<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let mut tokens = Vec::<String>::deserialize(d)?;
    if tokens.iter().any(|t| t.is_empty() || t.len() > 64 || !t.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))) {
        return Err(serde::de::Error::custom("Invalid take token."));
    }
    tokens.drain(..tokens.len().saturating_sub(20));
    Ok(tokens)
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Prior {
    pub at: i64,
    pub print: String,
    pub account: String,
}

impl SendReq {
    fn check_ids(&self) -> Res<()> {
        for id in [self.thread_id.as_deref(), self.draft_id.as_deref(), self.draft_message_id.as_deref()].into_iter().flatten().filter(|id| !id.is_empty()) {
            gmail::check_id(id)?;
        }
        for file in &self.forward_attachments {
            gmail::check_id(&file.message_id)?;
            if !gmail::attachment_id_ok(&file.id) { return Err("Invalid attachment id.".into()); }
        }
        Ok(())
    }

    // Draft saves replace Gmail file IDs. Only the outgoing content identifies a version.
    fn fingerprint(&self) -> String {
        let mut hash = Sha256::new();
        let mut field = |s: &str| {
            hash.update((s.len() as u64).to_be_bytes());
            hash.update(s.as_bytes());
        };
        for s in [&self.account, &self.from, &self.to, &self.cc, &self.bcc, &self.subject, &self.html] {
            field(s);
        }
        for file in &self.forward_attachments {
            field("forward");
            field(&file.filename);
        }
        for file in &self.uploads {
            field("upload");
            field(&file.filename);
            field(file.data.as_deref().unwrap_or(""));
            field(file.path.as_deref().unwrap_or(""));
        }
        b64url(&hash.finalize())
    }
}

/// A new send ID (Message-ID form, on the sender's domain).
pub fn new_message_id(from: &str) -> String {
    let domain = from.rsplit('@').next().filter(|d| !d.is_empty() && !d.contains(['<', '>', ' '])).unwrap_or("mailview.local");
    format!("<mv.{:x}.{:016x}@{}>", now_ms(), rand::thread_rng().next_u64(), domain.trim_end_matches('>'))
}

fn validate_send_id(id: &str) -> Res<()> {
    if id.is_empty() || id.len() > 100 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b"@._<>-".contains(&b)) {
        return Err("Invalid send ID.".into());
    }
    Ok(())
}

fn validate_send(req: &SendReq) -> Res<()> {
    req.check_ids()?;
    known(&req.account)?;
    if req.to.trim().is_empty() && req.cc.trim().is_empty() && req.bcc.trim().is_empty() {
        return Err("Add a recipient.".into());
    }
    if let Some(id) = &req.send_id {
        validate_send_id(id)?;
    }
    Ok(())
}

#[tauri::command]
async fn send(app: S<'_>, req: SendReq, delay_ms: Option<i64>) -> Res<Value> {
    send_or_queue(&app, req, delay_ms).await
}

/// `host_only`: ask the paired host Mac, which has its own queue, and never answer for it.
#[tauri::command]
async fn send_status(app: S<'_>, send_id: String, host_only: Option<bool>) -> Res<Value> {
    if host_only.unwrap_or(false) && remote::paired_client() {
        return remote::invoke_host("send_status", &json!({ "sendId": send_id })).await;
    }
    local_send_status(&app, &send_id).await
}

async fn local_send_status(app: &App, id: &str) -> Res<Value> {
    let mut status = app.store.send_status(id)?;
    // Edit takes the row out of the worker. A late receipt must still be
    // visible at the confirmation prompt, before the user clicks Send again.
    if status["state"] == "taken" {
        if let Some((account, thread)) = app.store.taken_attempt(id)? {
            known(&account)?;
            if already_sent(app, &account, id, thread.as_deref(), false).await?.is_some() {
                status["state"] = json!("sent");
                // The queue itself still says taken: it would accept this ID again.
                status["late"] = json!(true);
            }
        }
    }
    Ok(status)
}

async fn send_or_queue(app: &App, mut req: SendReq, delay_ms: Option<i64>) -> Res<Value> {
    validate_send(&req)?;
    req.send_id.get_or_insert_with(|| new_message_id(&req.from));
    if let Some(delay) = delay_ms {
        return features::enqueue(app, req, now_ms() + delay.clamp(0, 60_000), true);
    }
    // Even a caller that wants a synchronous answer must own a durable queue row first.
    let at = now_ms();
    let mut row = app.store.add_scheduled(&mut req, at, true, None)?;
    if let Some(sid) = row["sid"].as_i64().filter(|_| row["cancelled"] != true && row["attempted"] != true) {
        if let Some(claim) = app.store.claim_scheduled(sid, now_ms())? {
            return features::send_claim(app, sid, at, claim).await;
        }
    }
    if row["at"].is_number() { row["queued"] = json!(true); }
    Ok(row)
}

const INVALID_FROM: &str = "Invalid From address:";

fn sender_for<'a>(ids: &'a [SendAs], account: &str, from: &str, draft: bool) -> Res<&'a SendAs> {
    if !from.is_empty() {
        if let Some(me) = ids.iter().find(|s| s.email.eq_ignore_ascii_case(from)) {
            return Ok(me);
        }
        if !draft {
            return Err(format!("{INVALID_FROM} {from} is no longer set up for {account}. Open the message and choose another From address."));
        }
    }
    ids.iter().find(|s| s.is_default).or(ids.first()).ok_or_else(|| "No send-as address".into())
}

/// Drafts can still be saved when an alias was removed. Sending must never change the identity.
pub async fn build_raw(app: &App, req: &SendReq, calendar: Option<String>, with_files: bool) -> Res<String> {
    draft_raw(app, req, calendar, with_files).await.map(|(raw, _)| raw)
}

/// Also returns which kept files a draft could not get.
pub async fn draft_raw(app: &App, req: &SendReq, calendar: Option<String>, with_files: bool) -> Res<(String, Vec<usize>)> {
    if let Some(id) = &req.send_id {
        validate_send_id(id)?;
    }
    let ids = send_as_for(app, &req.account).await?;
    let me = sender_for(&ids, &req.account, &req.from, true)?;
    raw_from(app, req, calendar, with_files, me).await
}

const MISSING_FILE: &str = "Could not get the file";
fn missing_file(name: &str) -> String {
    format!("{MISSING_FILE} {name}: the message that held it changed or is gone")
}

/// The kept files as they are in the draft now. A file that is not there keeps its old ref.
async fn files_in_draft(app: &App, req: &SendReq) -> Res<Vec<FwdAtt>> {
    let kept = &req.forward_attachments;
    let Some(draft) = req.draft_id.as_deref().filter(|d| !d.is_empty()) else { return Ok(kept.clone()) };
    let draft = match app.gmail.get(&req.account, &format!("/drafts/{draft}?format=full")).await {
        Ok(d) => d,
        Err(e) if e.status == 404 => return Ok(kept.clone()),
        Err(e) => return Err(e.message),
    };
    if !features::own_version(app, req, &draft["message"]) { return Ok(kept.clone()); }
    let mut now = features::files_of(&draft["message"]);
    for a in kept {
        let same = |l: &[FwdAtt]| l.iter().filter(|f| f.filename == a.filename).count();
        let (found, wanted) = (same(&now), same(kept));
        let placed = kept.iter().filter(|f| f.filename == a.filename && draft["message"]["id"] == f.message_id).count();
        let uploads = req.uploads.iter().filter(|u| u.filename == a.filename).count();
        if found <= placed + uploads {
            // Only our uploads have this name here, not the kept file.
            now.retain(|f| f.filename != a.filename);
        } else if placed > 0 || found != wanted + uploads {
            return Err(missing_file(&a.filename)); // Nothing says which of them this mail kept.
        }
    }
    Ok(features::remap_files(kept, &now))
}

async fn raw_from(app: &App, req: &SendReq, calendar: Option<String>, with_files: bool, me: &SendAs) -> Res<(String, Vec<usize>)> {
    let mut attachments = vec![];
    let mut lost = vec![];
    let mut moved: Option<Vec<FwdAtt>> = None;
    for (i, a) in req.forward_attachments.iter().enumerate().filter(|_| with_files) {
        let file = |a: &FwdAtt| format!("/messages/{}/attachments/{}", a.message_id, a.id);
        let j = match app.gmail.get(&req.account, &file(a)).await {
            Ok(j) => j,
            Err(e) if e.status != 400 && e.status != 404 => return Err(e.message),
            // The ref points at an older version of the draft (each save makes a new message).
            Err(_) => {
                if moved.is_none() { moved = Some(files_in_draft(app, req).await?); }
                let now = &moved.as_ref().unwrap()[i];
                if (&now.message_id, &now.id) == (&a.message_id, &a.id) {
                    // A draft save goes on: the ref stays in our copy, and only a send stops here.
                    if req.send_id.is_none() { lost.push(i); continue; }
                    return Err(missing_file(&a.filename));
                }
                app.gmail.get(&req.account, &file(now)).await.map_err(|e| e.message)?
            }
        };
        attachments.push(mime::Attachment { filename: a.filename.clone(), mime_type: a.mime_type.clone(), data: b64url_decode(j["data"].as_str().unwrap_or("")), content_id: a.content_id.clone() });
    }
    if with_files {
        attachments.extend(extras::load_uploads(&req.uploads)?);
    }
    let raw = mime::build(&mime::Outgoing {
        from: mime::from_header(&me.name, &me.email),
        to: &req.to,
        cc: &req.cc,
        bcc: &req.bcc,
        subject: &req.subject,
        html: &req.html,
        in_reply_to: &req.in_reply_to,
        references: &req.references,
        attachments,
        calendar,
    });
    let raw = match &req.send_id {
        Some(id) => format!("X-Mailview-Send-Id: {id}\r\n{raw}"),
        None => match req.meta["sendId"].as_str() {
            Some(id) => format!("{}: {id}\r\n{raw}", features::COMPOSER),
            None => raw,
        },
    };
    Ok((raw, lost))
}

const UNCONFIRMED: &str = "Gmail did not confirm this mail. Check Sent before you send it again.";
const DRAFT_GONE: &str = "This draft was already sent or discarded on another device.";
const DRAFT_UNSURE: &str = "Gmail has not confirmed the first copy of this message. Check Sent before you send another.";

/// Only a matching header is evidence. A negative result (including index lag,
/// deletion, or mail beyond this bounded scan) never authorizes an automatic POST.
async fn already_sent(app: &App, account: &str, id: &str, thread: Option<&str>, bg: bool) -> Res<Option<Value>> {
    const HEADERS: &str = "format=metadata&metadataHeaders=From&metadataHeaders=X-Mailview-Send-Id";
    // Replies can already be visible on the thread while Sent is still indexing.
    if let Some(thread) = thread {
        if let Ok(t) = app.gmail.get_as(account, &format!("/threads/{}?{HEADERS}", urlencoding::encode(thread)), bg).await {
            for m in t["messages"].as_array().into_iter().flatten() {
                if m["labelIds"].as_array().is_some_and(|labels| labels.iter().any(|l| l == "SENT"))
                    && header(&m["payload"]["headers"], "X-Mailview-Send-Id") == id
                {
                    return Ok(Some(json!({ "id": m["id"], "threadId": m["threadId"] })));
                }
            }
        }
    }
    let mut path = String::from("/messages?labelIds=SENT&maxResults=25");
    let base = path.len();
    for _ in 0..4 {
        let j = app.gmail.get_as(account, &path, bg).await?;
        if j["messages"].is_null() && j["resultSizeEstimate"] == 0 {
            return Ok(None);
        }
        let error = "Could not check Gmail Sent.";
        for m in j["messages"].as_array().ok_or(error)? {
            let mid = m["id"].as_str().ok_or(error)?;
            if app.gmail.sent_matches(account, mid, id, bg).await? {
                return Ok(Some(m.clone()));
            }
        }
        let Some(next) = j["nextPageToken"].as_str() else { return Ok(None) };
        path.truncate(base);
        path.push_str("&pageToken=");
        path.push_str(&urlencoding::encode(next));
    }
    Ok(None)
}

fn send_decision(check: Res<Option<Value>>, confirmed: bool) -> Res<Option<Value>> {
    match check {
        Ok(Some(m)) => Ok(Some(json!({ "id": m["id"], "threadId": m["threadId"], "alreadySent": true }))),
        Ok(None) if confirmed => Ok(None),
        _ => Err(UNCONFIRMED.into()),
    }
}

async fn do_send(app: &App, req: &mut SendReq, calendar: Option<String>, since: Option<i64>) -> Res<Value> {
    req.send_id.get_or_insert_with(|| new_message_id(&req.from));
    deliver(app, req, calendar, since, None).await
}

async fn deliver(app: &App, req: &SendReq, calendar: Option<String>, since: Option<i64>, sid: Option<i64>) -> Res<Value> {
    validate_send(req)?;
    let id = req.send_id.as_deref().ok_or("Invalid send ID.")?;
    let thread = req.thread_id.as_deref();
    if since.is_some() {
        let account = req.prior.as_ref().map_or(&req.account, |prior| &prior.account);
        known(account).map_err(|_| UNCONFIRMED.to_string())?;
        // Only Edit -> explicit confirmation may try again, never a worker restart.
        let confirmed = req.prior.is_some() && req.meta["confirmedRetry"] == true;
        if let Some(found) = send_decision(already_sent(app, account, id, thread, false).await, confirmed)? {
            return Ok(found);
        }
    }
    let ids = send_as_for(app, &req.account).await?;
    let me = sender_for(&ids, &req.account, &req.from, false)?;
    let (raw, _) = raw_from(app, req, calendar, true, me).await?;
    let answer = app.gmail.send_message(&req.account, raw.as_bytes(), thread, req.draft_id.as_deref(), || {
        if let Some(sid) = sid { app.store.start_post(sid)?; }
        Ok(())
    }).await?;
    let Some(r) = answer else {
        return already_sent(app, &req.account, id, thread, false).await.ok().flatten().ok_or_else(|| UNCONFIRMED.to_string());
    };
    Ok(json!({ "id": r["id"], "threadId": r["threadId"] }))
}

const DRAFT_KEPT: &str = "Sent. Its draft may have newer edits, so it stays in Drafts";

/// Delete the draft of a sent mail, but only the version that was sent. True: it stays.
async fn drop_sent_draft(app: &App, account: &str, id: &str, version: Option<&str>) -> bool {
    let path = format!("/drafts/{id}");
    match app.gmail.get(account, &format!("{path}?format=minimal")).await {
        Ok(d) if version.is_some_and(|v| d["message"]["id"] == v) => {
            if app.gmail.call(account, reqwest::Method::DELETE, &path, None, false).await.is_ok() {
                app.store.kv_del(&format!("draft:{id}"));
            }
            false
        }
        Ok(_) => {
            app.store.release_draft(account, id);
            true
        }
        Err(e) => {
            if e.status == 404 { app.store.kv_del(&format!("draft:{id}")); }
            false
        }
    }
}

// A failed reminder or draft cleanup must never retry a delivered message.
// True: the draft stays, because it is not the version that was sent.
async fn after_send(app: &App, req: &SendReq, r: &Value) -> bool {
    let kept = match req.draft_id.as_deref().filter(|d| !d.is_empty()) {
        Some(d) => drop_sent_draft(app, &req.account, d, req.draft_message_id.as_deref()).await,
        None => false,
    };
    if let (Some(at), Some(t)) = (req.remind_at, r["threadId"].as_str()) {
        // Pull fresh labels first so the reminder finds the thread in the cache.
        refresh_threads(app, &req.account, vec![t.to_string()], false).await;
        if let Err(e) = features::snooze(app, &req.account, t, at, "remind").await {
            let _ = app.handle.emit("notice", json!({ "message": format!("Sent, but could not set the reminder: {e}") }));
        }
    }
    app.wake.notify_one();
    kept
}

#[tauri::command]
async fn save_attachment(app: S<'_>, account: String, message_id: String, id: String, filename: String) -> Res<String> {
    known(&account)?;
    let data = attcache::bytes_with(&app, &account, &message_id, &id, "", &filename, "").await?;
    let dir = home().join("Downloads");
    let (path, _) = attach::write_private(attach::Destination::Downloads(&dir), &filename, &data)?;
    #[cfg(target_os = "macos")]
    gmail::spawn_reaped(std::process::Command::new("open").arg("-R").arg(&path));
    #[cfg(not(target_os = "macos"))]
    gmail::spawn_reaped(std::process::Command::new("xdg-open").arg(&dir));
    Ok(path.display().to_string())
}

#[tauri::command]
fn list_waiting(app: S, account: String, days: Option<i64>) -> Res<Vec<ThreadRow>> {
    Ok(extras::waiting(&app, &account_list(&account)?, days.unwrap_or_else(extras::waiting_days)))
}
#[tauri::command]
async fn list_labels(app: S<'_>, account: String) -> Res<Vec<Value>> {
    extras::list_labels(&app, &account).await
}
#[tauri::command]
async fn create_label(app: S<'_>, account: String, name: String) -> Res<Option<String>> {
    known(&account)?;
    features::label_id(&app, &account, name.trim(), true).await
}
#[tauri::command]
async fn mute(app: S<'_>, account: String, id: String, on: bool) -> Res<()> {
    extras::mute(&app, &account, &id, on).await
}
#[tauri::command]
async fn block(app: S<'_>, account: String, id: String, email: String) -> Res<()> {
    extras::block(&app, &account, &id, &email).await
}
#[tauri::command]
fn unblock(email: String) -> Res<()> {
    extras::unblock(&email)
}
/// `account|id` → "watch" or "silence", for the list marks and the thread toolbar.
#[tauri::command]
fn thread_notify_list(app: S) -> HashMap<String, String> {
    extras::thread_notify_map(&app)
}
/// Watch, silence or default for one thread. A paired Mac sets it here and on the host Mac.
#[tauri::command]
async fn set_thread_notify(app: S<'_>, account: String, id: String, mode: String) -> Res<Value> {
    extras::set_thread_notify(&app, &account, &id, &mode).await
}
#[tauri::command]
fn toggle_vip(email: String) -> Res<bool> {
    extras::toggle_vip(&email)
}
#[tauri::command]
fn person(app: S, email: String) -> Res<Value> {
    Ok(extras::person(&app, &email, &account_list("all")?))
}
#[tauri::command]
fn get_settings() -> Value {
    extras::get_settings()
}
#[tauri::command]
fn set_settings(app: S, patch: Value) -> Res<Value> {
    extras::set_settings(&app, &patch)
}
#[tauri::command]
fn read_file(path: String) -> Res<Value> {
    extras::read_file(&path)
}
#[tauri::command]
fn pending_ops(app: S) -> usize {
    extras::pending_ops(&app)
}

#[tauri::command]
fn open_link(url: String) -> Res<()> {
    if url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:") || url.starts_with("obsidian://") {
        open_url(&url);
        Ok(())
    } else {
        Err("Blocked link".into())
    }
}

#[tauri::command]
fn remove_account(app: S, account: String) -> Res<()> {
    if app.store.has_scheduled(&account)? {
        return Err("This account has unsent mail. Send or cancel it in Send later before removing the account.".into());
    }
    let _lock = ACCOUNT_WRITE.lock().unwrap();
    let mut list = get_accounts()?;
    list.retain(|a| a.email != account);
    extras::save_json(&conf_dir().join("accounts.json"), &list)?;
    kc_del(KC_SERVICE, &format!("refresh:{account}"));
    app.gmail.forget(&account);
    attcache::forget_account(&app, &account);
    app.store.forget_account(&account);
    Ok(())
}

// ---- search, contacts, snooze, send later, unsubscribe, invites, drafts, viewer ----

#[tauri::command]
fn search_local(app: S, q: String, account: String) -> Res<Vec<ThreadRow>> {
    Ok(app.store.search(&q, &account_list(&account)?, 200))
}

#[tauri::command]
fn suggest(app: S, prefix: String) -> Vec<(String, String)> {
    if prefix.trim().len() < 1 { return vec![]; }
    app.store.suggest(&prefix, 8)
}

#[tauri::command]
async fn snooze(app: S<'_>, account: String, id: String, until: i64, kind: Option<String>) -> Res<()> {
    features::snooze(&app, &account, &id, until, kind.as_deref().unwrap_or("snooze")).await
}

#[tauri::command]
async fn unsnooze(app: S<'_>, account: String, id: String) -> Res<()> {
    features::unsnooze(&app, &account, &id, true).await
}

#[tauri::command]
fn snooze_times(app: S) -> HashMap<String, (i64, String)> {
    app.store.snoozes().into_iter().map(|(a, id, until, kind)| (format!("{a}|{id}"), (until, kind))).collect()
}

/// A number when it is held here (not paired) or on the host. An object with `local` when the host
/// could not be reached and the message was held on this Mac instead. `sid` is a number either way.
#[tauri::command]
async fn schedule_send(app: S<'_>, req: SendReq, at: i64, host_only: Option<bool>) -> Res<Value> {
    remote::schedule_send_for(&app, req, at, host_only.unwrap_or(false)).await
}

#[tauri::command]
async fn list_scheduled(app: S<'_>) -> Res<Vec<Value>> {
    remote::list_scheduled_for(&app).await
}

/// Return the cancelled request plus `sendAt`, its actual deadline for Undo.
/// `local` is the mark from list_scheduled: that row lives on this Mac, not on the host.
#[tauri::command]
async fn cancel_scheduled(app: S<'_>, sid: i64, local: Option<bool>) -> Res<Value> {
    remote::cancel_scheduled_for(&app, sid, local.unwrap_or(false)).await
}

#[tauri::command]
async fn reschedule_send(app: S<'_>, sid: i64, at: i64, local: Option<bool>) -> Res<Value> {
    remote::reschedule_send_for(&app, sid, at, local.unwrap_or(false)).await
}

#[tauri::command]
async fn unsubscribe_plan(app: S<'_>, account: String, id: String) -> Res<Value> {
    features::unsubscribe_plan(&app, &account, &id).await
}

#[tauri::command]
async fn unsubscribe(app: S<'_>, account: String, id: String, method: String, review: String, send_id: Option<String>) -> Res<Value> {
    features::unsubscribe(&app, &account, &id, &method, &review, send_id).await
}

#[tauri::command]
async fn rsvp(app: S<'_>, account: String, thread_id: String, message_id: String, response: String) -> Res<Value> {
    features::rsvp(&app, &account, &thread_id, &message_id, &response).await
}

#[tauri::command]
fn rsvp_state(app: S, account: String, uid: String) -> Option<String> {
    features::rsvp_state(&app, &account, &uid)
}

#[tauri::command]
async fn open_draft(app: S<'_>, account: String, thread_id: String) -> Res<Value> {
    features::open_draft(&app, &account, &thread_id).await
}
#[tauri::command]
async fn save_draft(app: S<'_>, req: SendReq) -> Res<Value> {
    features::save_draft(&app, req).await
}
#[tauri::command]
async fn delete_draft(app: S<'_>, account: String, draft_id: String) -> Res<Vec<Value>> {
    features::delete_draft(&app, &account, &draft_id).await
}
#[tauri::command]
async fn delete_drafts(app: S<'_>, account: String, thread_id: String, message_id: Option<String>) -> Res<Vec<Value>> {
    features::delete_drafts(&app, &account, &thread_id, message_id.as_deref()).await
}
#[tauri::command]
async fn restore_drafts(app: S<'_>, account: String, saved: Vec<Value>) -> Res<()> {
    features::restore_drafts(&app, &account, saved).await
}

#[tauri::command]
async fn attachment_data(app: S<'_>, account: String, message_id: String, id: String) -> Res<String> {
    features::attachment_data(&app, &account, &message_id, &id).await
}

/// Write an attachment to a private temp file and open it in the system viewer.
#[tauri::command]
async fn open_attachment(app: S<'_>, account: String, message_id: String, id: String, filename: String) -> Res<()> {
    known(&account)?;
    let data = attcache::bytes_with(&app, &account, &message_id, &id, "", &filename, "").await?;
    let (path, _) = attach::write_private(attach::Destination::Viewer, &filename, &data)?;
    open_url(&path.display().to_string());
    Ok(())
}

/// Split inboxes: labels set by your own mail filters. Override with "splits" in config.json.
#[tauri::command]
fn splits() -> Vec<String> {
    match config()["splits"].as_array() {
        Some(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        None => ["Receipts", "Notifications", "News", "Marketing", "Social"].iter().map(|s| s.to_string()).collect(),
    }
}

// Only the page knows whether an incoming proposal would interrupt the owner.
#[tauri::command]
fn show_proposal(window: tauri::WebviewWindow) -> Result<(), String> {
    window.show().map_err(|e| e.to_string())
}

#[tauri::command]
fn mcp_command() -> String {
    let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_else(|_| "mailview".into());
    format!("claude mcp add --scope user mailview -- \"{exe}\" mcp")
}

fn query_map(path: &str) -> HashMap<String, String> {
    path.split_once('?')
        .map(|(_, q)| {
            q.split('&')
                .filter_map(|kv| kv.split_once('='))
                .map(|(k, v)| (k.to_string(), urlencoding::decode(&v.replace('+', " ")).map(|s| s.into_owned()).unwrap_or_default()))
                .collect()
        })
        .unwrap_or_default()
}

// ---- calendar ----

#[tauri::command]
async fn chat_status(app: S<'_>) -> Res<Vec<Value>> {
    Ok(chat::status(&app).await)
}
#[tauri::command]
fn chat_list(app: S<'_>) -> Vec<Value> {
    chat::list(&app)
}
#[tauri::command]
async fn chat_messages(app: S<'_>, account: String, space: String) -> Res<Vec<Value>> {
    chat::messages(&app, &account, &space).await
}
#[tauri::command]
fn chat_mark(app: S<'_>, account: String, space: String, flag: String, on: bool) -> Res<()> {
    chat::set_flag(&app, &account, &space, &flag, on)
}
#[tauri::command]
async fn chat_send(app: S<'_>, account: String, space: String, text: String, thread: Option<String>) -> Res<Value> {
    let r = chat::send(&app, &account, &space, &text, thread.as_deref()).await?;
    let _ = chat::refresh(&app).await;
    Ok(r)
}
#[tauri::command]
async fn chat_read(app: S<'_>, account: String, space: String, read: bool) -> Res<()> {
    chat::mark_read(&app, &account, &space, read).await?;
    let _ = app.handle.emit("chats", ());
    Ok(())
}
#[tauri::command]
fn chat_group(app: S<'_>, account: String, space: String, group: String) -> Res<()> {
    chat::set_group(&app, &account, &space, &group)
}
#[tauri::command]
async fn chat_start(app: S<'_>, account: String, emails: Vec<String>, text: String) -> Res<String> {
    let s = chat::start(&app, &account, &emails, &text).await?;
    let _ = chat::refresh(&app).await;
    Ok(s)
}
#[tauri::command]
async fn chat_people(app: S<'_>, account: String, q: String) -> Res<Vec<Value>> {
    chat::find_people(&app, &account, &q).await
}
#[tauri::command]
async fn chat_media(app: S<'_>, account: String, resource: String, thumb: Option<bool>) -> Res<String> {
    chat::media_b64(&app, &account, &resource, thumb.unwrap_or(false)).await
}
#[tauri::command]
async fn chat_refresh(app: S<'_>) -> Res<Vec<Value>> {
    Ok(chat::refresh(&app).await)
}
/// Connect a Slack workspace with a pasted User OAuth Token (kept in the keychain).
#[tauri::command]
async fn slack_connect(app: S<'_>, token: String) -> Res<Value> {
    let t = slack::connect(&app, &token).await?;
    standby::sign_ins_changed(&app);
    let _ = chat::refresh(&app).await;
    let _ = app.handle.emit("chats", ());
    Ok(t)
}
#[tauri::command]
fn slack_disconnect(app: S<'_>, team: String) -> Res<()> {
    slack::disconnect(&app, &team);
    standby::sign_ins_changed(&app);
    let _ = app.handle.emit("chats", ());
    Ok(())
}
#[tauri::command]
async fn calendar_status(app: S<'_>) -> Res<Vec<Value>> {
    Ok(calendar::status(&app).await)
}
#[tauri::command]
async fn list_events(app: S<'_>, account: String, from: i64, to: i64, details: Option<bool>) -> Res<Value> {
    Ok(calendar::list(&app, &account_list(&account)?, from, to, details.unwrap_or(false)).await)
}
#[tauri::command]
async fn rsvp_event(app: S<'_>, account: String, id: String, answer: String) -> Res<Value> {
    rsvp_event_for(&app, &account, &id, &answer).await
}

pub async fn rsvp_event_for(app: &App, account: &str, id: &str, answer: &str) -> Res<Value> {
    let (account, id, answer) = (account.to_string(), id.to_string(), answer.to_string());
    let mine: Vec<String> = send_as_for(&app, &account).await.map(|v| v.into_iter().map(|s| s.email.to_lowercase()).collect()).unwrap_or_default();
    let mine = if mine.is_empty() { vec![account.to_lowercase()] } else { mine };
    let r = calendar::rsvp_by_id(&app, &account, &id, &answer, &mine).await?;
    app.wake.notify_one();
    Ok(r)
}
#[tauri::command]
async fn invite_context(app: S<'_>, account: String, uid: String, organizer: Option<String>, start: Option<i64>, end: Option<i64>) -> Res<Value> {
    calendar::invite_context(&app, &account, &uid, organizer, start, end).await
}
#[tauri::command]
async fn create_event(app: S<'_>, req: calendar::EventReq) -> Res<Value> {
    let r = calendar::create(&app, &req).await?;
    app.wake.notify_one();
    Ok(r)
}
/// Edit an event. UI only (not an MCP or CLI tool). `req.sendUpdates` is "all" or "none".
#[tauri::command]
async fn update_event(app: S<'_>, req: calendar::UpdateReq) -> Res<Value> {
    calendar::update(&app, &req).await
}
/// Delete (cancel) an event I organize. UI only. `send_updates` is "all" or "none".
#[tauri::command]
async fn delete_event(app: S<'_>, account: String, id: String, send_updates: String) -> Res<()> {
    calendar::delete_checked(&app, &account, &id, &send_updates).await
}

#[tauri::command]
fn google_client_status(handle: tauri::AppHandle) -> Value {
    let source = handle.try_state::<Arc<App>>().map(|app| app.gmail.client().source);
    json!({ "ready": source.is_some(), "source": source })
}

// Setup runs before App exists. A failed sign-in can return here to correct a typo.
#[tauri::command]
async fn set_google_client(handle: tauri::AppHandle, id: String, secret: String) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let pending = SIGN_IN.lock().unwrap();
        if pending.is_some() {
            return Err("Cancel the current sign-in before changing the Google client.".into());
        }
        let app = handle.try_state::<Arc<App>>();
        let client = gmail::save_client(id, secret, app.is_some())?;
        if let Some(app) = app {
            app.gmail.replace_client(client);
            standby::sign_ins_changed(&app);
        } else {
            start_core(&handle, client)?;
        }
        Ok(())
    }).await.map_err(|_| "Could not finish Google setup. Try again.")?
}

// Keep the OAuth URL and state inside the core, including when reopening the browser.
enum SignInAction { Cancel, Reopen }
type SignInOwner = tokio::sync::mpsc::UnboundedSender<SignInAction>;
static SIGN_IN: Mutex<Option<SignInOwner>> = Mutex::new(None);

fn commit_sign_in(slot: &Mutex<Option<SignInOwner>>, mine: &SignInOwner, write: impl FnOnce() -> Res<String>) -> Res<String> {
    let mut pending = slot.lock().unwrap();
    if !pending.as_ref().is_some_and(|current| current.same_channel(mine)) {
        return Err("Sign-in cancelled.".into());
    }
    // Cancellation or a new attempt cannot be acknowledged halfway through this write.
    let result = write();
    *pending = None;
    result
}

/// OAuth with PKCE through a one-time loopback listener; the browser does the sign-in.
/// `expect`: sign in again to an account that is already here (for example to add
/// calendar access). Google then preselects it, and a different account is refused.
#[tauri::command]
async fn add_account(app: S<'_>, expect: Option<String>, chat: Option<bool>, action: Option<String>) -> Res<String> {
    let (mine, mut controls) = {
        let mut pending = SIGN_IN.lock().unwrap();
        if let Some(action) = action {
            match action.as_str() {
                "cancel" => pending.take().ok_or("Sign-in has ended.")?.send(SignInAction::Cancel),
                "reopen" => pending.as_ref().ok_or("Sign-in has ended.")?.send(SignInAction::Reopen),
                _ => return Err("Unknown sign-in action.".into()),
            }.map_err(|_| "Sign-in has ended.")?;
            return Ok(String::new());
        }
        // A closed browser tab leaves the first try waiting. A new try replaces it.
        if let Some(old) = pending.take() {
            let _ = old.send(SignInAction::Cancel);
        }
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        *pending = Some(tx.clone());
        (tx, rx)
    };
    let result = sign_in(&app, expect, chat, &mine, &mut controls).await;
    let mut pending = SIGN_IN.lock().unwrap();
    if pending.as_ref().is_some_and(|p| p.same_channel(&mine)) {
        *pending = None;
    }
    result
}

async fn sign_in(app: &App, expect: Option<String>, chat: Option<bool>, mine: &SignInOwner, controls: &mut tokio::sync::mpsc::UnboundedReceiver<SignInAction>) -> Res<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect = format!("http://127.0.0.1:{port}/");
    let mut buf = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut buf);
    let verifier = b64url(&buf);
    rand::thread_rng().fill_bytes(&mut buf);
    let state = b64url(&buf[..16]);
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let hint = expect.as_deref().map(|e| format!("&login_hint={}", urlencoding::encode(e))).unwrap_or_default();
    let url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&include_granted_scopes=true&prompt={}&state={}&code_challenge={}&code_challenge_method=S256{hint}",
        urlencoding::encode(&app.gmail.client().id),
        urlencoding::encode(&redirect),
        urlencoding::encode(&format!("{SCOPE} {CAL_SCOPE}{}", if chat.unwrap_or(false) { format!(" {}", chat::SCOPES.join(" ")) } else { String::new() })),
        urlencoding::encode("consent select_account"),
        state,
        challenge
    );
    open_url(&url);
    let finish = finish_sign_in(app, expect, listener, state, redirect, verifier, mine);
    tokio::pin!(finish);
    loop {
        tokio::select! {
            biased;
            action = controls.recv() => match action {
                Some(SignInAction::Reopen) => open_url(&url),
                _ => return Err("Sign-in cancelled.".into()),
            },
            result = &mut finish => return result,
        }
    }
}

async fn finish_sign_in(app: &App, expect: Option<String>, listener: tokio::net::TcpListener, state: String, redirect: String, verifier: String, mine: &SignInOwner) -> Res<String> {
    let code = tokio::time::timeout(Duration::from_secs(600), async {
        loop {
            let (mut sock, _) = listener.accept().await.map_err(|e| e.to_string())?;
            let mut req = vec![0u8; 8192];
            let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(3), sock.read(&mut req)).await else { continue };
            if n == 0 { continue; }
            let line = String::from_utf8_lossy(&req[..n]).lines().next().unwrap_or("").to_string();
            let query = query_map(line.split_whitespace().nth(1).unwrap_or("/"));
            if query.get("state") != Some(&state) {
                let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                continue;
            }
            let msg = if query.contains_key("code") { "Signed in. You can close this tab and go back to Mailview." } else { "Sign-in was cancelled. You can close this tab." };
            let html = format!("<!doctype html><meta charset=utf-8><title>Mailview</title><p style=\"font:16px -apple-system,sans-serif;margin:40px\">{msg}</p>");
            let _ = sock
                .write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len()).as_bytes())
                .await;
            return match query.get("code") {
                Some(c) => Ok(c.clone()),
                None => Err(format!("Google said: {}", query.get("error").cloned().unwrap_or_default())),
            };
        }
    })
    .await
    .map_err(|_| "Sign-in timed out.".to_string())??;
    let j = app
        .gmail
        .token_request(&[("grant_type", "authorization_code"), ("code", &code), ("redirect_uri", &redirect), ("code_verifier", &verifier)])
        .await?;
    let refresh = j["refresh_token"].as_str().ok_or("Google sent no refresh token. Remove Mailview at myaccount.google.com/permissions and try again.")?;
    let access = j["access_token"].as_str().unwrap_or("").to_string();
    let prof: Value = app
        .gmail
        .http
        .get("https://gmail.googleapis.com/gmail/v1/users/me/profile")
        .bearer_auth(&access)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let email = prof["emailAddress"].as_str().ok_or("Could not read the Gmail profile")?.to_string();
    if let Some(want) = &expect {
        if !want.eq_ignore_ascii_case(&email) {
            return Err(format!("You signed in as {email}, not {want}. Nothing changed. Try again and pick {want}."));
        }
    }
    let granted = j["scope"].as_str().unwrap_or("");
    if !granted.split_whitespace().any(|s| s == SCOPE) {
        return Err("Google did not give mail access. Try again and leave the Gmail box ticked.".into());
    }
    commit_sign_in(&SIGN_IN, mine, || {
        let _lock = ACCOUNT_WRITE.lock().unwrap();
        let mut list = get_accounts()?;
        kc_set(KC_SERVICE, &format!("refresh:{email}"), refresh)?;
        app.gmail.set_scopes(&email, granted);
        app.gmail.set_token(&email, access, j["expires_in"].as_u64().unwrap_or(3600));
        if !list.iter().any(|a| a.email == email) {
            list.push(Account { email: email.clone(), color: COLORS[list.len() % COLORS.len()].into() });
            extras::save_json(&conf_dir().join("accounts.json"), &list)?;
        }
        standby::sign_ins_changed(app);
        app.wake.notify_one();
        Ok(email)
    })
}

/// ⌘Q hides the window. Stop completely and SIGTERM set this, then exit 0.
static EXITING: AtomicBool = AtomicBool::new(false);

fn request_exit() {
    EXITING.store(true, Ordering::SeqCst);
}

/// User Quit (⌘Q, the Quit menu) has no exit code. A real stop passes a code, or set the flag first.
pub fn quit_should_exit(code: Option<i32>, stop_requested: bool) -> bool {
    code.is_some() || stop_requested
}

fn hide_windows(app: &tauri::AppHandle) {
    for (_, w) in app.webview_windows() {
        let _ = w.hide();
    }
}

fn stop_completely(app: &tauri::AppHandle) {
    if let Err(e) = standby::stop() {
        eprintln!("Cannot stop standby: {e}");
        return;
    }
    shutdown(app);
}

fn shutdown(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Arc<App>>() {
        state.store.flush();
    }
    request_exit();
    app.exit(0);
}

/// The predefined Quit item calls NSApp `terminate:`, which tao does not let the app cancel, so it
/// cannot be turned into a hide. Replace it with our own ⌘Q item that hides every window, and add
/// "Stop Mailview completely". A logout or restart still quits normally (it never goes through ⌘Q).
fn install_quit_items(app: &tauri::AppHandle) {
    use tauri::menu::{MenuItem, MenuItemKind, PredefinedMenuItem};
    let Some(menu) = app.menu() else { return };
    let Ok(items) = menu.items() else { return };
    let Some(sub) = items.iter().find_map(|i| i.as_submenu()) else { return };
    let Ok(sub_items) = sub.items() else { return };
    let quit_at = sub_items.iter().position(|i| matches!(i, MenuItemKind::Predefined(p) if p.text().map(|t| t.starts_with("Quit")).unwrap_or(false)));
    let pos = match quit_at {
        Some(at) => {
            let _ = sub.remove_at(at);
            at
        }
        None => sub_items.len(),
    };
    let Ok(hide) = MenuItem::with_id(app, "hide-quit", "Close Mailview (keeps running)", true, Some("CmdOrCtrl+Q")) else { return };
    let Ok(stop) = MenuItem::with_id(app, "stop-completely", "Stop Mailview completely", true, None::<&str>) else { return };
    let _ = sub.insert(&stop, pos);
    let _ = sub.insert(&hide, pos);
    if let Ok(sep) = PredefinedMenuItem::separator(app) {
        let _ = sub.insert(&sep, pos);
    }
}

/// The standard items take ⌘Z and ⌘A before the page sees them, and in a list they do nothing. These ask the page (editMenu in ui/commands.js).
fn install_edit_items(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, MenuItemKind};
    let Some(menu) = app.menu() else { return Ok(()) };
    let edit = menu.items()?.into_iter().find_map(|i| i.as_submenu().filter(|s| s.text().is_ok_and(|t| t == "Edit")).cloned());
    let Some(edit) = edit else { return Ok(()) };
    for (name, id, key) in [("Undo", "edit-undo", "CmdOrCtrl+Z"), ("Redo", "edit-redo", "CmdOrCtrl+Shift+Z"), ("Select All", "edit-selectAll", "CmdOrCtrl+A")] {
        let Some(at) = edit.items()?.iter().position(|i| matches!(i, MenuItemKind::Predefined(p) if p.text().is_ok_and(|t| t == name))) else { continue };
        edit.remove_at(at)?;
        edit.insert(&MenuItem::with_id(app, id, name, true, Some(key))?, at)?;
    }
    Ok(())
}

fn edit_event(app: &tauri::AppHandle, command: &str) {
    let windows = app.webview_windows();
    if let Some(w) = windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.values().next()) {
        let _ = w.eval(format!("window.editMenu ? editMenu('{command}') : document.execCommand('{command}')"));
    }
}

#[cfg(unix)]
fn watch_term(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        use tokio::signal::unix::{signal, SignalKind};
        // Install stops the app with SIGTERM. Exit 0 so launchd (SuccessfulExit=false) does not restart it.
        let Ok(mut term) = signal(SignalKind::terminate()) else { return };
        term.recv().await;
        shutdown(&app);
    });
}

fn single_instance() -> bool {
    standby::single_instance().unwrap_or_else(|e| {
        eprintln!("Cannot secure the Mailview data folder or lock: {e}");
        std::process::exit(1);
    })
}

fn core(handle: Handle, client: gmail::OAuthClient) -> Res<Arc<App>> {
    let gmail = Gmail::new(client)?;
    let store = Store::open(&data_dir().join("cache.db"))?;
    store.reindex();
    Ok(Arc::new(App { gmail, store, send_as: Mutex::new(HashMap::new()), labels: Mutex::new(HashMap::new()), fetch_fails: Mutex::new(HashMap::new()), body_fails: Mutex::new(HashMap::new()), wake: Notify::new(), send_wake: Notify::new(), handle }))
}

fn workers(app: &Arc<App>) {
    tauri::async_runtime::spawn(sync_loop(app.clone()));
    tauri::async_runtime::spawn(features::ticker(app.clone()));
    tauri::async_runtime::spawn(features::send_loop(app.clone()));
    tauri::async_runtime::spawn(features::backfill(app.clone()));
    tauri::async_runtime::spawn(chat::sync_loop(app.clone()));
    std::thread::spawn(grammar::warm);
}

fn start_core(handle: &tauri::AppHandle, client: gmail::OAuthClient) -> Res<()> {
    let app = core(Handle::Desktop(handle.clone()), client)?;
    standby::sign_ins_changed(&app);
    handle.manage(app.clone());
    let servers = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = mcp::serve(servers.clone()) { eprintln!("{e}"); }
        if let Err(e) = remote::serve(servers).await { eprintln!("{e}"); }
    });
    workers(&app);
    extras::first_run(&app);
    Ok(())
}

fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn serve() -> Res<()> {
    if !single_instance() {
        eprintln!("Mailview is already running.");
        return Ok(());
    }
    let client = gmail::load_client().map_err(|_| "Open Mailview on this Mac and finish Google client setup before running `mailview serve`.")?;
    serve_core(client, None).map(|_| ())
}

fn serve_core(client: gmail::OAuthClient, standby_warning: Option<&str>) -> Res<bool> {
    let assets = context().assets;
    tauri::async_runtime::block_on(async move {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
        let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
        let app = core(Handle::Headless(assets.into()), client)?;
        if standby_warning.is_none() { standby::sign_ins_changed(&app); }
        mcp::serve(app.clone())?;
        let remote_on = remote::serve(app.clone()).await?;
        if let Some(warning) = standby_warning { standby::serving(warning)?; }
        workers(&app);
        if remote_on {
            eprintln!("Mailview ready");
        } else {
            eprintln!("Mailview is running with remote access disabled.");
        }
        let hand_back = tokio::select! {
            _ = term.recv() => false,
            _ = interrupt.recv() => { standby::stop()?; false },
            _ = standby::HAND_BACK.notified(), if standby_warning.is_some() => true,
        };
        app.store.flush();
        Ok(hand_back)
    })
}

fn main() {
    #[cfg(feature = "testkit")]
    testkit::init();
    let started = std::time::Instant::now();
    // A command (`mailview list`, `mailview help`, …) runs and exits; no command opens the app.
    if let Some(code) = cli::main(&std::env::args().skip(1).collect::<Vec<_>>()) {
        // exit() skips the buffer flush: without this a piped answer (`| jq`, `> file`) is lost.
        use std::io::Write;
        let _ = std::io::stdout().flush();
        let _ = std::io::stderr().flush();
        std::process::exit(code);
    }
    let background = std::env::args().any(|a| a == "--background");
    // One Mailview per Mac. A second copy (launchd at login racing an agent bridge's `open`, say)
    // would run the send-later job too. It exits 0, so launchd does not restart it.
    if !single_instance() {
        eprintln!("Mailview is already running.");
        std::process::exit(0);
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        // Closing the window hides it. ⌘Q does too. Stop Mailview completely really exits.
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                let _ = w.hide();
                api.prevent_close();
            }
        })
        .on_menu_event(|app, event| {
            if zoom::menu_event(app, event.id().as_ref()) { return; }
            match event.id().as_ref() {
                "stop-completely" => stop_completely(app),
                "hide-quit" => hide_windows(app),
                "edit-undo" => edit_event(app, "undo"),
                "edit-redo" => edit_event(app, "redo"),
                "edit-selectAll" => edit_event(app, "selectAll"),
                _ => {}
            }
        })
        .setup(move |tapp| {
            install_quit_items(tapp.handle());
            if let Err(e) = install_edit_items(tapp.handle()) { eprintln!("Cannot change the Edit menu: {e}"); }
            if let Err(e) = zoom::install_menu(tapp.handle()) { eprintln!("Cannot add the zoom menu: {e}"); }
            #[cfg(unix)]
            watch_term(tapp.handle().clone());
            let page = match gmail::load_client() {
                Ok(client) => {
                    start_core(tapp.handle(), client)?;
                    "index.html"
                }
                Err(_) => "setup.html",
            };

            let window = WebviewWindowBuilder::new(tapp, "main", WebviewUrl::App(page.into()))
                .title("Mailview")
                .initialization_script(zoom::first_script())
                .on_page_load(|window, _| zoom::page_loaded(&window))
                .inner_size(1440.0, 900.0)
                // The phone layout starts below 761 px. It is for the web app on a phone only, so the
                // desktop window stops at 800 px wide (the compact desktop layout, menu in a drawer).
                .min_inner_size(800.0, 480.0)
                // Started at login: run hidden until the dock icon is clicked.
                .visible(!background)
                // Let the page get dropped files as HTML5 File objects (composer attachments).
                .disable_drag_drop_handler()
                // Links in mail open in the default browser, never inside the app.
                .on_new_window({
                    let h = tapp.handle().clone();
                    move |url, _| {
                        let u = url.as_str();
                        if std::env::var_os("MAILVIEW_DEBUG").is_some() {
                            eprintln!("new-window {}", url.scheme());
                        }
                        // The page opens it (once), so a link the page already opened
                        // on mouse release is not opened twice.
                        if u.starts_with("http://") || u.starts_with("https://") || u.starts_with("mailto:") {
                            let _ = h.emit("link-new-window", u);
                        }
                        tauri::webview::NewWindowResponse::Deny
                    }
                })
                .on_navigation({
                    let h = tapp.handle().clone();
                    move |url| {
                        let s = url.scheme();
                        let host = url.host_str().unwrap_or("");
                        let ok = s == "tauri" || s == "about" || s == "data" || host == "tauri.localhost" || host == "localhost" || host == "127.0.0.1";
                        // Cmd-click and middle-click on a link in mail try to navigate the
                        // mail frame. Never load it here; the page decides (it opens the
                        // link only if the user just pressed that link).
                        if std::env::var_os("MAILVIEW_DEBUG").is_some() {
                            eprintln!("navigate {s} allowed={ok}");
                        }
                        if !ok && (s == "http" || s == "https" || s == "mailto") {
                            let _ = h.emit("link-blocked", url.as_str());
                        }
                        ok
                    }
                })
                .build()?;
            zoom::restore(&window);
            if std::env::var_os("MAILVIEW_DEBUG").is_some() {
                eprintln!("Mailview ready in {} ms", started.elapsed().as_millis());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            google_client_status, set_google_client,
            get_accounts, sync_now, list, thread, prefetch_threads, modify, send_as, send, send_status, save_attachment, open_link, remove_account, add_account,
            search_local, suggest, snooze, unsnooze, snooze_times, schedule_send, list_scheduled, cancel_scheduled, reschedule_send, unsubscribe_plan, unsubscribe, rsvp, rsvp_state,
            open_draft, attachment_data, open_attachment, splits, mcp_command, show_proposal,
            list_waiting, list_labels, create_label, mute, block, unblock, thread_notify_list, set_thread_notify, toggle_vip, person, get_settings, set_settings, read_file, pending_ops, delete_drafts, restore_drafts,
            calendar_status, list_events, rsvp_event, invite_context, create_event, update_event, delete_event, save_draft, delete_draft,
            chat_status, chat_list, chat_messages, chat_refresh, chat_mark, chat_send, chat_read, chat_group, chat_start, chat_people, chat_media, slack_connect, slack_disconnect,
            remote::remote_status, remote::remote_pair, remote::remote_unpair,
            standby::standby_status, standby::set_standby, zoom::zoom,
            grammar::check_text, grammar::grammar_ignore_word,
            sort::sort_preview, sort::sort_apply, sort::sort_undo, sort::sort_note_archive, sort::sort_add_rule,
            sort::panel::sorter_state, sort::panel::sorter_put_back, sort::panel::sorter_propose, sort::panel::sorter_add_rule, sort::panel::sorter_remove_rule
        ])
        .build(context())
        .expect("error while starting Mailview");
    app.run(|h, e| {
        match &e {
            // Dock icon click, or `mailview` (`open -a`), brings the hidden window back.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(w) = h.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            // Exit with no code (the last window went away): stay up. ⌘Q is the hide-quit menu item above.
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                if !quit_should_exit(*code, EXITING.load(Ordering::SeqCst)) {
                    api.prevent_exit();
                    hide_windows(h);
                }
            }
            tauri::RunEvent::Exit => {
                if let Some(state) = h.try_state::<Arc<App>>() {
                    state.store.flush();
                }
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_sign_in_can_write_accounts() {
        let (old, _old_rx) = tokio::sync::mpsc::unbounded_channel();
        let (current, _rx) = tokio::sync::mpsc::unbounded_channel();
        let slot = Mutex::new(None);
        assert!(commit_sign_in(&slot, &old, || panic!("cancelled attempt wrote an account")).is_err());
        *slot.lock().unwrap() = Some(current.clone());
        assert!(commit_sign_in(&slot, &old, || panic!("replaced attempt wrote an account")).is_err());
        let result = commit_sign_in(&slot, &current, || {
            assert!(slot.try_lock().is_err());
            Ok("work@example.com".into())
        });
        assert_eq!(result.unwrap(), "work@example.com");
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn send_id_cannot_add_headers() {
        for id in ["abc-123._@<>", &"a".repeat(100)] {
            assert!(validate_send_id(id).is_ok());
        }
        for id in ["", "a b", "id\r\nBcc: other@example.com", "a\n", &"a".repeat(101)] {
            assert!(validate_send_id(id).is_err());
        }
    }

    #[test]
    fn a_failed_sent_check_never_authorizes_a_send() {
        assert_eq!(send_decision(Err("header unavailable".into()), true).unwrap_err(), UNCONFIRMED);
        assert_eq!(send_decision(Ok(None), false).unwrap_err(), UNCONFIRMED);
        assert_eq!(send_decision(Ok(None), true).unwrap(), None);
        let found = send_decision(Ok(Some(json!({"id":"m","threadId":"t"}))), false).unwrap().unwrap();
        assert_eq!(found, json!({"id":"m","threadId":"t","alreadySent":true}));
    }

    #[test]
    fn quit_hides_unless_stop_was_asked() {
        assert!(!quit_should_exit(None, false), "⌘Q");
        assert!(quit_should_exit(Some(0), false), "Stop completely");
        assert!(quit_should_exit(None, true), "SIGTERM set the flag first");
    }

    #[test]
    fn display_name_order() {
        let e = "me@example.com";
        assert_eq!(display_name("Gmail Name", "Conf", "Seen", e), "Gmail Name");
        assert_eq!(display_name("", "Conf", "Seen", e), "Conf");
        assert_eq!(display_name("", "", "Seen Name", e), "Seen Name");
        assert_eq!(display_name("", "", "", e), "");
        // An address is never used as a name.
        assert_eq!(display_name("me@example.com", "", "\"other@example.com\"", e), "");
        assert_eq!(display_name("  ", "\"Quoted Name\"", "", e), "Quoted Name");
    }

    #[test]
    fn conf_name_forms() {
        assert_eq!(conf_name(&json!("One Name"), "a@example.com"), "One Name");
        assert_eq!(conf_name(&json!({ "a@example.com": "A Name" }), "a@example.com"), "A Name");
        assert_eq!(conf_name(&json!({ "a@example.com": "A Name" }), "b@example.com"), "");
        assert_eq!(conf_name(&Value::Null, "a@example.com"), "");
    }

    #[test]
    fn from_line_has_name() {
        let n = display_name("", "", "Test Person", "a@example.com");
        assert_eq!(mime::from_header(&n, "a@example.com"), "Test Person <a@example.com>");
    }

    #[test]
    fn a_landed_thread_is_not_a_failure() {
        let ids = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        // Failed in inbox, written from starred: not a failure, so the point may move.
        let left = failures_after(&ids(&["t1", "t2", "t1"]), &ids(&["t1"]));
        assert_eq!(left, ids(&["t2"]));
        assert_eq!(sync_point_after("100", "140", &left).as_deref(), Some("100"));
        let none = failures_after(&ids(&["t1"]), &ids(&["t1"]));
        assert!(none.is_empty());
        assert_eq!(sync_point_after("100", "140", &none).as_deref(), Some("140"));
    }

    #[test]
    fn failed_ids_keep_the_sync_point() {
        assert_eq!(sync_point_after("100", "140", &[]).as_deref(), Some("140"));
        // A quota or network miss must not skip that history.
        assert_eq!(sync_point_after("100", "140", &["t1".into()]).as_deref(), Some("100"));
        assert_eq!(sync_point_after("100", "140", &["t1".into(), "t2".into()]).as_deref(), Some("100"));
        // First sync that could not fetch: leave the point unset so the next pass is a full sync.
        assert_eq!(sync_point_after("", "140", &["t1".into()]), None);
        assert_eq!(sync_point_after("", "140", &[]).as_deref(), Some("140"));
        // Same point, nothing failed: still fine to store it.
        assert_eq!(sync_point_after("100", "100", &[]).as_deref(), Some("100"));
    }

    #[test]
    fn fail_cap_lets_the_point_advance() {
        let ids = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        let mut counts = HashMap::new();
        for _ in 0..2 {
            let cap = apply_fail_cap(&counts, &ids(&["t1"]), &ids(&["t1"]), false, 3);
            assert_eq!(cap.hold, ids(&["t1"]));
            assert!(cap.give_up.is_empty());
            assert_eq!(sync_point_after("100", "140", &cap.hold).as_deref(), Some("100"));
            counts = cap.counts;
        }
        // The third failure in a row no longer holds the point, and is logged once.
        let cap = apply_fail_cap(&counts, &ids(&["t1"]), &ids(&["t1"]), false, 3);
        assert!(cap.hold.is_empty());
        assert_eq!(cap.give_up, ids(&["t1"]));
        assert_eq!(cap.counts.get("t1"), Some(&3));
        assert_eq!(sync_point_after("100", "140", &cap.hold).as_deref(), Some("140"));
        let again = apply_fail_cap(&cap.counts, &ids(&["t1"]), &ids(&["t1"]), false, 3);
        assert!(again.hold.is_empty());
        assert!(again.give_up.is_empty());
        // A success clears the streak.
        let ok = apply_fail_cap(&again.counts, &ids(&["t1"]), &[], false, 3);
        assert!(ok.counts.is_empty());
        // A landing sibling is cleared; the one that failed still holds.
        let mixed = apply_fail_cap(&HashMap::from([("t1".into(), 2)]), &ids(&["t1", "t2"]), &ids(&["t2"]), false, 3);
        assert!(!mixed.counts.contains_key("t1"));
        assert_eq!(mixed.hold, ids(&["t2"]));
        assert_eq!(mixed.counts.get("t2"), Some(&1));
    }

    #[test]
    fn quota_wait_does_not_count_toward_the_fail_cap() {
        let ids = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        let counts = HashMap::from([("t1".into(), 2u32)]);
        let cool = apply_fail_cap(&counts, &ids(&["t1", "t2"]), &ids(&["t1", "t2"]), true, 3);
        // Still two, not three: a quota miss must keep retrying.
        assert_eq!(cool.counts.get("t1"), Some(&2));
        assert_eq!(cool.counts.get("t2"), None);
        assert_eq!(cool.hold, ids(&["t1", "t2"]));
        assert!(cool.give_up.is_empty());
        assert_eq!(sync_point_after("100", "140", &cool.hold).as_deref(), Some("100"));
        // Already given up, but a cooling pass still holds the point and does not log again.
        let capped = HashMap::from([("t1".into(), 3u32)]);
        let cool = apply_fail_cap(&capped, &ids(&["t1"]), &ids(&["t1"]), true, 3);
        assert_eq!(cool.hold, ids(&["t1"]));
        assert!(cool.give_up.is_empty());
        assert_eq!(cool.counts.get("t1"), Some(&3));
        // A success during that wait still clears its streak. The one that missed stays at 2.
        let both = HashMap::from([("t1".into(), 2u32), ("t2".into(), 2u32)]);
        let cleared = apply_fail_cap(&both, &ids(&["t1", "t2"]), &ids(&["t2"]), true, 3);
        assert!(!cleared.counts.contains_key("t1"));
        assert_eq!(cleared.counts.get("t2"), Some(&2));
        assert_eq!(cleared.hold, ids(&["t2"]));
    }

    #[test]
    fn stale_body_is_not_current() {
        assert!(body_is_current("10", "10"));
        assert!(!body_is_current("11", "10"));
        assert!(!body_is_current("11", ""));
        // No row history yet: the cached body is the best we have.
        assert!(body_is_current("", "10"));
        assert!(body_is_current("", ""));
    }
}
