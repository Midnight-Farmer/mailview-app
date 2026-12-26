//! Prefetch cache for mail attachments on the host Mac.
//!
//! Gmail stays the store. This is a local copy so an agent can save a file without
//! waiting on the network. Removing a cached file never deletes anything in Gmail.
//! A paired Mac does not prefetch; it asks the host Mac for cached files.

use crate::gmail::{b64url_decode, Res};
use crate::store::AttStored;
use crate::{config, now_ms, App};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const SKIP_LABELS: [&str; 4] = ["SPAM", "TRASH", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"];
const INLINE_MAX: u64 = 200 * 1024;
const DAY_MS: i64 = 86_400_000;
const FAIL_CAP: i64 = 3;

#[derive(Clone, Debug)]
pub struct Policy {
    pub enabled: bool,
    pub max_bytes: u64,
    pub keep_days: i64,
    pub max_file: u64,
    keep_by_account: Value,
}

/// Default on for the sync host only. `sortHost: false` or a paired Mac (`remoteHost`) is off.
/// An explicit `attachmentCache.enabled` wins.
pub fn cache_on(explicit: Option<bool>, sort_host: Option<bool>, paired: bool) -> bool {
    if let Some(b) = explicit {
        return b;
    }
    if paired {
        return false;
    }
    sort_host.unwrap_or(true)
}

pub fn policy_from(cfg: &Value, paired: bool) -> Policy {
    let c = &cfg["attachmentCache"];
    let gb = c["maxGB"].as_f64().unwrap_or(5.0).clamp(0.1, 100.0);
    let keep = c["keepDays"].as_i64().unwrap_or(30).clamp(1, 3650);
    let mb = c["maxFileMB"].as_f64().unwrap_or(25.0).clamp(1.0, 50.0);
    Policy {
        enabled: cache_on(c["enabled"].as_bool(), cfg["sortHost"].as_bool(), paired),
        max_bytes: (gb * 1024.0 * 1024.0 * 1024.0) as u64,
        keep_days: keep,
        max_file: (mb * 1024.0 * 1024.0) as u64,
        keep_by_account: c.get("keepDaysByAccount").cloned().unwrap_or_else(|| json!({})),
    }
}

pub fn enabled() -> bool {
    policy_from(&config(), crate::remote::paired_client()).enabled
}

#[derive(Debug, PartialEq)]
enum Retention {
    Default,
    Days(i64),
    Invalid,
}

impl Policy {
    fn retention(&self, account: &str) -> Retention {
        let Some(entries) = self.keep_by_account.as_object() else { return Retention::Invalid };
        let Some((_, value)) = entries.iter().find(|(email, _)| email.eq_ignore_ascii_case(account)) else {
            return Retention::Default;
        };
        let days = value.as_f64().or_else(|| value.as_str()?.trim().parse::<f64>().ok());
        match days {
            Some(n) if n >= 0.0 && n.fract() == 0.0 && n <= i64::MAX as f64 => Retention::Days(n as i64),
            _ => Retention::Invalid,
        }
    }

    fn keep_ms(&self, account: &str) -> i64 {
        match self.retention(account) {
            Retention::Default => self.keep_days.saturating_mul(DAY_MS),
            Retention::Days(days) => days.saturating_mul(DAY_MS),
            Retention::Invalid => i64::MAX, // Still subject to the size cap and missing-thread cleanup.
        }
    }

    fn prefetch_since(&self, account: &str, now: i64) -> Option<i64> {
        match self.retention(account) {
            Retention::Days(days) if days > 0 => Some(now.saturating_sub(days.saturating_mul(DAY_MS))),
            _ => None,
        }
    }
}

pub fn skip_thread(labels: &[String]) -> bool {
    labels.iter().any(|l| SKIP_LABELS.iter().any(|s| l.eq_ignore_ascii_case(s)))
}

/// Inbox threads on every account, plus recent mail for accounts with a keep window.
fn want_thread(labels: &[String], date_ms: i64, since: Option<i64>) -> bool {
    !skip_thread(labels) && (labels.iter().any(|l| l == "INBOX") || since.is_some_and(|start| date_ms >= start))
}

/// Skip junk threads' files, small inline images, and anything over the file cap.
pub fn skip_file(mime: &str, content_id: &str, size: Option<u64>, max_file: u64) -> bool {
    if size.is_some_and(|n| n > max_file) {
        return true;
    }
    let inline_image = !content_id.is_empty() && mime.to_ascii_lowercase().starts_with("image/");
    inline_image && size.unwrap_or(0) < INLINE_MAX
}

/// A quota or backoff miss is retried next sync and does not count toward the give-up.
pub fn counts_as_failure(status: u16, msg: &str) -> bool {
    !(status == 429 || status == 404 || msg.contains("slow down") || msg.contains("quota") || msg.contains("Quota"))
}

#[derive(Clone, Debug)]
pub struct EvictItem {
    pub key: String,
    pub last_used: i64,
    pub size: u64,
    pub in_inbox: bool,
    pub missing: bool,
    pub age_ms: i64,
    pub keep_ms: i64,
}

/// Day-limit drops first, then least recently used until the cap fits. Keys to delete.
pub fn plan_evict(files: &[EvictItem], cap: u64) -> Vec<String> {
    let mut drop = vec![];
    let mut keep = vec![];
    for f in files {
        if f.missing || (!f.in_inbox && f.age_ms > f.keep_ms) {
            drop.push(f.key.clone());
        } else {
            keep.push(f);
        }
    }
    keep.sort_by_key(|f| f.last_used);
    let mut total: u64 = keep.iter().map(|f| f.size).sum();
    for f in &keep {
        if total <= cap {
            break;
        }
        drop.push(f.key.clone());
        total = total.saturating_sub(f.size);
    }
    drop
}

fn safe_component(id: &str) -> Result<String, String> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains('\0') || id == "." || id == ".." || id.contains("..") {
        return Err("bad id".into());
    }
    if id.len() <= 200 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Ok(id.to_string());
    }
    if id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') && id.len() <= 2048 {
        use sha2::{Digest, Sha256};
        return Ok(Sha256::digest(id.as_bytes()).iter().map(|b| format!("{b:02x}")).collect());
    }
    Err("bad id".into())
}

/// `<root>/<account>/<messageId>/<attachmentId>`, one component each. Long ids are hashed.
pub fn cache_file(root: &Path, account: &str, message_id: &str, attachment_id: &str) -> Result<PathBuf, String> {
    let account = crate::attach::safe_account(account);
    if account.starts_with('.') || account.contains('/') {
        return Err("bad account".into());
    }
    let path = root.join(account).join(safe_component(message_id)?).join(safe_component(attachment_id)?);
    if !path.starts_with(root) {
        return Err("cache path left its folder".into());
    }
    Ok(path)
}

pub fn cache_root() -> PathBuf {
    crate::home().join("Library/Caches/Mailview/attachments")
}

fn set_mode(path: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
    }
    let _ = (path, mode);
}

fn ensure_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let root = cache_root();
    let mut cur = root.clone();
    if let Ok(rel) = dir.strip_prefix(&root) {
        set_mode(&cur, 0o700);
        for c in rel.components() {
            cur.push(c);
            set_mode(&cur, 0o700);
        }
    } else {
        set_mode(dir, 0o700);
    }
    Ok(())
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        ensure_dir(dir)?;
    }
    let tmp = PathBuf::from(format!("{}.part", path.display()));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    set_mode(path, 0o600);
    Ok(())
}

fn file_ok(path: &str, size: i64) -> bool {
    if path.is_empty() || size < 0 {
        return false;
    }
    std::fs::metadata(path).map(|m| m.is_file() && m.len() == size as u64).unwrap_or(false)
}

fn read_hit(app: &App, account: &str, message_id: &str, id: &str) -> Option<Vec<u8>> {
    let row = app.store.att_get(account, message_id, id)?;
    if !file_ok(&row.path, row.size) {
        return None;
    }
    let bytes = std::fs::read(&row.path).ok()?;
    if bytes.len() as i64 != row.size {
        return None;
    }
    app.store.att_touch(account, message_id, id, now_ms());
    Some(bytes)
}

struct Meta {
    thread_id: String,
    filename: String,
    mime: String,
}

fn remember(app: &App, account: &str, message_id: &str, id: &str, bytes: &[u8], meta: &Meta) {
    let Ok(path) = cache_file(&cache_root(), account, message_id, id) else { return };
    if write_file(&path, bytes).is_err() {
        return;
    }
    let now = now_ms();
    let prev = app.store.att_get(account, message_id, id);
    let filename = if meta.filename.is_empty() { prev.as_ref().map(|p| p.filename.clone()).unwrap_or_else(|| "attachment".into()) } else { meta.filename.clone() };
    let mime = if meta.mime.is_empty() { prev.as_ref().map(|p| p.mime.clone()).unwrap_or_default() } else { meta.mime.clone() };
    let thread_id = if meta.thread_id.is_empty() { prev.as_ref().map(|p| p.thread_id.clone()).unwrap_or_default() } else { meta.thread_id.clone() };
    app.store.att_upsert(&AttStored {
        account: account.into(),
        message_id: message_id.into(),
        attachment_id: id.into(),
        thread_id,
        filename,
        mime,
        size: bytes.len() as i64,
        path: path.display().to_string(),
        fetched_at: now,
        last_used_at: now,
        fails: 0,
    });
}

/// Bytes for one attachment. Cache first (size must match); otherwise Gmail, then fill the cache.
pub async fn bytes(app: &App, account: &str, message_id: &str, id: &str) -> Res<Vec<u8>> {
    bytes_with(app, account, message_id, id, "", "", "").await
}

pub async fn bytes_with(app: &App, account: &str, message_id: &str, id: &str, thread_id: &str, filename: &str, mime: &str) -> Res<Vec<u8>> {
    crate::gmail::check_id(message_id)?;
    if !crate::gmail::attachment_id_ok(id) { return Err("Invalid attachment id.".into()); }
    if enabled() {
        if let Some(hit) = read_hit(app, account, message_id, id) {
            return Ok(hit);
        }
    }
    let j = match app.gmail.get(account, &format!("/messages/{message_id}/attachments/{id}")).await {
        Ok(j) => j,
        Err(e) => {
            if e.status == 404 {
                drop_one(app, account, message_id, id);
            }
            return Err(e.message);
        }
    };
    let raw = b64url_decode(j["data"].as_str().unwrap_or(""));
    if raw.is_empty() && j["data"].as_str().unwrap_or("").is_empty() {
        return Err("Gmail returned no data for that attachment.".into());
    }
    if enabled() {
        remember(app, account, message_id, id, &raw, &Meta { thread_id: thread_id.into(), filename: filename.into(), mime: mime.into() });
    }
    Ok(raw)
}

pub fn drop_one(app: &App, account: &str, message_id: &str, id: &str) {
    if let Some(row) = app.store.att_get(account, message_id, id) {
        if !row.path.is_empty() {
            let _ = std::fs::remove_file(&row.path);
        }
    }
    app.store.att_delete(account, message_id, id);
}

/// A thread Gmail no longer has. Local files only.
pub fn drop_thread(app: &App, account: &str, thread_id: &str) {
    for path in app.store.att_paths_for_thread(account, thread_id) {
        let _ = std::fs::remove_file(&path);
    }
    app.store.att_delete_thread(account, thread_id);
}

pub fn forget_account(app: &App, account: &str) {
    for row in app.store.att_for_account(account, "") {
        if !row.path.is_empty() {
            let _ = std::fs::remove_file(&row.path);
        }
    }
}

struct Job {
    account: String,
    thread_id: String,
    message_id: String,
    attachment_id: String,
    filename: String,
    mime: String,
    size: Option<u64>,
}

fn jobs_in(body: &Value, account: &str, thread_id: &str, max_file: u64) -> Vec<Job> {
    let mut out = vec![];
    for m in body["messages"].as_array().into_iter().flatten() {
        let mid = m["id"].as_str().unwrap_or("");
        if mid.is_empty() {
            continue;
        }
        for key in ["attachments", "inline"] {
            for a in m[key].as_array().into_iter().flatten() {
                let id = a["id"].as_str().unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                let mime = a["mimeType"].as_str().unwrap_or("");
                let cid = a["contentId"].as_str().unwrap_or("");
                let size = a["size"].as_u64().or_else(|| a["size"].as_i64().filter(|n| *n >= 0).map(|n| n as u64));
                if skip_file(mime, cid, size, max_file) {
                    continue;
                }
                out.push(Job {
                    account: account.into(),
                    thread_id: thread_id.into(),
                    message_id: mid.into(),
                    attachment_id: id.into(),
                    filename: a["filename"].as_str().filter(|s| !s.is_empty()).unwrap_or("attachment").into(),
                    mime: mime.into(),
                    size,
                });
            }
        }
    }
    out
}

fn quota_msg(msg: &str) -> bool {
    msg.contains("slow down") || msg.contains("quota") || msg.contains("Quota") || msg.contains("waiting for Gmail")
}

/// After a sync, on the sync host. Never awaited by the sync loop. One run at a time is the caller's job.
pub async fn prefetch(app: &App) {
    let pol = policy_from(&config(), crate::remote::paired_client());
    if !pol.enabled {
        return;
    }
    let now = now_ms();
    let mut jobs = vec![];
    for a in crate::accounts() {
        if app.gmail.cooling(&a.email) {
            continue;
        }
        let threads = candidate_threads(app, &a.email, pol.prefetch_since(&a.email, now));
        for t in threads {
            if app.gmail.cooling(&a.email) {
                break;
            }
            let body = match app.store.body(&a.email, &t.id).and_then(|j| serde_json::from_str::<Value>(&j).ok()) {
                Some(v) => v,
                // The inbox warm-up brings these bodies, a few in each pass.
                None if t.labels.iter().any(|l| l == "INBOX") => continue,
                None if crate::gave_up_body(app, &a.email, &t.id, &t.history_id) => continue,
                None => match crate::warm_body(app, &a.email, &t.id, &t.history_id).await {
                    Ok(v) => v,
                    Err(e) if e.contains("404") => {
                        drop_thread(app, &a.email, &t.id);
                        continue;
                    }
                    Err(e) if quota_msg(&e) => break,
                    Err(_) => continue,
                },
            };
            jobs.extend(jobs_in(&body, &a.email, &t.id, pol.max_file));
        }
    }
    use futures::stream::{self, StreamExt};
    stream::iter(jobs)
        .for_each_concurrent(3, |job| async move {
            download_one(app, &job).await;
        })
        .await;
    evict(app, &pol);
}

fn candidate_threads(app: &App, account: &str, since: Option<i64>) -> Vec<crate::mail::ThreadRow> {
    let mut rows = app.store.list("INBOX", &[account.to_string()], 500);
    if let Some(start) = since {
        rows.extend(app.store.threads_since(account, start, 500));
    }
    let mut seen = std::collections::HashSet::new();
    rows.retain(|t| seen.insert(t.id.clone()) && want_thread(&t.labels, t.date, since));
    rows.sort_by(|a, b| b.date.cmp(&a.date));
    rows
}

async fn download_one(app: &App, job: &Job) {
    if app.gmail.cooling(&job.account) {
        return;
    }
    if let Some(row) = app.store.att_get(&job.account, &job.message_id, &job.attachment_id) {
        if file_ok(&row.path, row.size) && job.size.is_none_or(|n| n == row.size as u64) {
            return;
        }
        if row.fails >= FAIL_CAP && !file_ok(&row.path, row.size) {
            return;
        }
    }
    if job.size.is_some_and(|n| n > policy_from(&config(), false).max_file) {
        return;
    }
    match app.gmail.get_bg(&job.account, &format!("/messages/{}/attachments/{}", job.message_id, job.attachment_id)).await {
        Ok(j) => {
            let raw = b64url_decode(j["data"].as_str().unwrap_or(""));
            if raw.is_empty() {
                let _ = app.store.att_fail(&job.account, &job.message_id, &job.attachment_id, &job.thread_id);
                return;
            }
            remember(app, &job.account, &job.message_id, &job.attachment_id, &raw, &Meta { thread_id: job.thread_id.clone(), filename: job.filename.clone(), mime: job.mime.clone() });
        }
        Err(e) if e.status == 404 => drop_one(app, &job.account, &job.message_id, &job.attachment_id),
        Err(e) if !counts_as_failure(e.status, &e.message) => {}
        Err(_) => {
            let _ = app.store.att_fail(&job.account, &job.message_id, &job.attachment_id, &job.thread_id);
        }
    }
}

fn evict(app: &App, pol: &Policy) {
    let now = now_ms();
    let rows = app.store.att_all();
    let items: Vec<EvictItem> = rows
        .iter()
        .map(|r| {
            let thread = app.store.get(&r.account, &r.thread_id);
            let in_inbox = thread.as_ref().is_some_and(|t| t.labels.iter().any(|l| l == "INBOX"));
            let missing = r.thread_id.is_empty() || thread.is_none();
            // An empty thread id means we cached from a direct open before we knew the thread. Keep it for LRU only.
            let missing = missing && !r.thread_id.is_empty();
            let date = thread.as_ref().map(|t| t.date).unwrap_or(0);
            let age = now.saturating_sub(date);
            let keep = pol.keep_ms(&r.account);
            EvictItem { key: format!("{}|{}|{}", r.account, r.message_id, r.attachment_id), last_used: r.last_used_at, size: r.size.max(0) as u64, in_inbox, missing, age_ms: age, keep_ms: keep }
        })
        .collect();
    let drop_keys = plan_evict(&items, pol.max_bytes);
    for key in drop_keys {
        let mut p = key.split('|');
        let (Some(account), Some(mid), Some(id)) = (p.next(), p.next(), p.next()) else { continue };
        drop_one(app, account, mid, id);
    }
}

/// Split a query on spaces, but not inside double quotes: from:"Ann Lee" stays one token.
fn tokens(q: &str) -> Vec<String> {
    let (mut out, mut cur, mut quoted) = (vec![], String::new(), false);
    for c in q.chars() {
        if c == '"' {
            quoted = !quoted;
        }
        if c.is_whitespace() && !quoted {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// OR, groups and braces combine terms: only Gmail can apply them, and its answer is not
/// filtered again here.
fn has_logic(q: &str) -> bool {
    // Quoted values and names like "Invoice (1).pdf" are not groups: a group opens a token
    // with ( or { and a later (or the same) token closes it with ) or }.
    let t: Vec<String> = tokens(q).into_iter().filter(|t| !t.contains('"')).collect();
    let opens = t.iter().position(|x| x.trim_start_matches('-').starts_with(['(', '{']));
    t.iter().any(|x| x == "OR") || opens.is_some_and(|i| t[i..].iter().any(|x| x.ends_with([')', '}'])))
}

fn query_words(q: &str) -> (Vec<String>, Vec<(String, String)>) {
    let mut words = vec![];
    let mut fields = vec![];
    if has_logic(q) {
        return (words, fields);
    }
    for tok in tokens(q) {
        let tok = tok.as_str();
        // A negated word (-foo) was already applied by the search.
        if tok.starts_with('-') {
            continue;
        }
        if let Some((k, v)) = tok.split_once(':') {
            let v = v.strip_prefix('"').and_then(|x| x.strip_suffix('"')).unwrap_or(v);
            if matches!(k, "from" | "subject" | "filename") && !v.is_empty() {
                fields.push((k.to_string(), v.to_lowercase()));
                continue;
            }
            // Any other operator (newer_than:, has:, after:, is:, label:, …) was applied by
            // Gmail or the local search; it is not a word to find in the file name.
            if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphabetic() || c == '_') {
                continue;
            }
        }
        let w: String = tok.chars().filter(|c| c.is_alphanumeric() || *c == '@' || *c == '.' || *c == '-' || *c == '_').collect();
        if !w.is_empty() {
            words.push(w.to_lowercase());
        }
    }
    (words, fields)
}

fn text_hit(filename: &str, from: &str, subject: &str, words: &[String], fields: &[(String, String)]) -> bool {
    let blob = format!("{filename} {from} {subject}").to_lowercase();
    if !words.iter().all(|w| blob.contains(w)) {
        return false;
    }
    // from: and subject: must all match; several filename: values match any one (pdf or docx).
    let name = filename.to_lowercase();
    let names: Vec<&String> = fields.iter().filter(|(k, _)| k == "filename").map(|(_, v)| v).collect();
    if !names.is_empty() && !names.iter().any(|v| name.contains(v.as_str())) {
        return false;
    }
    fields.iter().filter(|(k, _)| k != "filename").all(|(k, v)| {
        let hay = if k == "from" { from } else { subject };
        hay.to_lowercase().contains(v)
    })
}

/// The operators the cached_only and thread_id paths can apply themselves (no search runs
/// there): dates and has:attachment. Returns (newest-after ms, older-than ms). Any other
/// operator is an error, so a filter is never dropped without a word.
fn local_bounds(query: &str, now: i64) -> Res<(Option<i64>, Option<i64>)> {
    if has_logic(query) {
        return Err("With cached_only or thread_id, OR and ( ) groups cannot be applied. Search without cached_only.".into());
    }
    let (mut after, mut before) = (None::<i64>, None::<i64>);
    let day = |v: &str| -> Option<i64> {
        let p: Vec<i64> = v.split(['/', '-']).filter_map(|x| x.parse().ok()).collect();
        (p.len() == 3).then(|| crate::calendar::days_from_civil(p[0], p[1], p[2]) * 86_400_000)
    };
    let span = |v: &str| -> Option<i64> {
        let (n, u) = v.split_at(v.len().checked_sub(1)?);
        let n: i64 = n.parse().ok()?;
        Some(n * match u { "d" => 86_400_000, "m" => 30 * 86_400_000, "y" => 365 * 86_400_000, _ => return None })
    };
    for tok in tokens(query) {
        let tok = tok.as_str();
        let bad = || format!("With cached_only or thread_id, \"{tok}\" cannot be applied. Leave it out, or search without cached_only.");
        if tok.starts_with('-') || tok == "OR" {
            return Err(bad());
        }
        let Some((k, v)) = tok.split_once(':') else { continue };
        if matches!(k, "from" | "subject" | "filename") || k.is_empty() || !k.chars().all(|c| c.is_ascii_alphabetic() || c == '_') {
            continue;
        }
        let ms = match k {
            "newer_than" | "older_than" => span(v).map(|d| now - d),
            "after" | "before" => day(v),
            "has" if v == "attachment" => continue,
            _ => None,
        }
        .ok_or_else(bad)?;
        if matches!(k, "newer_than" | "after") {
            after = Some(after.map_or(ms, |a: i64| a.max(ms)));
        } else {
            before = Some(before.map_or(ms, |b: i64| b.min(ms)));
        }
    }
    Ok((after, before))
}

fn in_bounds(date: i64, (after, before): (Option<i64>, Option<i64>)) -> bool {
    after.is_none_or(|a| date >= a) && before.is_none_or(|b| date < b)
}

fn needs_gmail(q: &str) -> bool {
    has_logic(q) || tokens(q).iter().any(|t| {
        let Some((k, _)) = t.split_once(':') else { return false };
        !matches!(k, "from" | "to" | "subject" | "is" | "in" | "filename")
    })
}

fn row_json(filename: &str, mime: &str, size: i64, message_id: &str, attachment_id: &str, thread_id: &str, date: i64, from: &str, subject: &str, cached: bool) -> Value {
    json!({
        "filename": filename, "mime": mime, "size": size,
        "messageId": message_id, "attachmentId": attachment_id, "threadId": thread_id,
        "date": crate::calendar::iso_utc(date), "from": from, "subject": subject, "cached": cached,
    })
}

fn cached_flag(app: &App, account: &str, message_id: &str, id: &str, size: i64) -> bool {
    app.store.att_get(account, message_id, id).is_some_and(|r| file_ok(&r.path, if r.size > 0 { r.size } else { size }))
}

fn rows_from_body(app: &App, account: &str, thread_id: &str, body: &Value, words: &[String], fields: &[(String, String)]) -> Vec<Value> {
    let mut out = vec![];
    for m in body["messages"].as_array().into_iter().flatten() {
        let mid = m["id"].as_str().unwrap_or("");
        let from = m["from"].as_str().unwrap_or("");
        let subject = m["subject"].as_str().unwrap_or("");
        let date = m["date"].as_i64().unwrap_or(0);
        for a in m["attachments"].as_array().into_iter().flatten() {
            let filename = a["filename"].as_str().unwrap_or("");
            if !text_hit(filename, from, subject, words, fields) {
                continue;
            }
            let id = a["id"].as_str().unwrap_or("");
            let size = a["size"].as_i64().unwrap_or(0);
            let mut row = row_json(filename, a["mimeType"].as_str().unwrap_or(""), size, mid, id, thread_id, date, from, subject, cached_flag(app, account, mid, id, size));
            row["account"] = json!(account);
            out.push(row);
        }
    }
    out
}

/// Find attachments without the agent reading each thread.
pub async fn list(app: &std::sync::Arc<App>, a: &Value) -> Res<Value> {
    let account = a["account"].as_str().unwrap_or("all");
    let query = a["query"].as_str().unwrap_or("").trim();
    let thread_id = a["thread_id"].as_str().unwrap_or("").trim();
    let cached_only = a["cached_only"].as_bool().unwrap_or(false);
    let limit = a["limit"].as_u64().unwrap_or(50).min(200) as usize;
    let accts = crate::account_list(account)?;
    let (words, fields) = query_words(query);
    let bounds = if cached_only || !thread_id.is_empty() { local_bounds(query, crate::now_ms())? } else { (None, None) };
    if cached_only {
        let mut out = vec![];
        for acct in &accts {
            for r in app.store.att_for_account(acct, thread_id) {
                if !file_ok(&r.path, r.size) {
                    continue;
                }
                let thread = app.store.get(acct, &r.thread_id);
                let from = thread.as_ref().map(|t| t.from.as_str()).unwrap_or("");
                let subject = thread.as_ref().map(|t| t.subject.as_str()).unwrap_or("");
                let date = thread.as_ref().map(|t| t.date).unwrap_or(r.fetched_at);
                if !thread_id.is_empty() && r.thread_id != thread_id {
                    continue;
                }
                if !text_hit(&r.filename, from, subject, &words, &fields) || !in_bounds(date, bounds) {
                    continue;
                }
                let mut row = row_json(&r.filename, &r.mime, r.size, &r.message_id, &r.attachment_id, &r.thread_id, date, from, subject, true);
                row["account"] = json!(acct);
                out.push(row);
                if out.len() >= limit {
                    return Ok(json!(out));
                }
            }
        }
        return Ok(json!(out));
    }
    if !thread_id.is_empty() {
        let acct = accts.first().filter(|_| accts.len() == 1).cloned().or_else(|| app.store.att_all().into_iter().find(|r| r.thread_id == thread_id).map(|r| r.account));
        let Some(acct) = acct.or_else(|| accts.iter().find(|a| app.store.get(a, thread_id).is_some()).cloned()) else {
            return Err("Give the account with thread_id.".into());
        };
        let body = match app.store.body(&acct, thread_id).and_then(|j| serde_json::from_str(&j).ok()) {
            Some(v) => v,
            None => crate::fetch_body(app, &acct, thread_id, false).await?,
        };
        let mut rows = rows_from_body(app, &acct, thread_id, &body, &words, &fields);
        rows.retain(|r| r["date"].as_str().and_then(crate::calendar::parse_rfc3339).is_none_or(|d| in_bounds(d, bounds)));
        rows.truncate(limit);
        return Ok(json!(rows));
    }
    // The local index has no file names: filename: is matched on the attachments below.
    // With only filename: words, Gmail (which knows filename:) finds the threads.
    let local_q = tokens(query).into_iter().filter(|t| !t.starts_with("filename:")).collect::<Vec<_>>().join(" ");
    let threads = if !query.is_empty() && (needs_gmail(query) || local_q.is_empty()) {
        crate::features::remote_search(app, account, query).await?
    } else if !query.is_empty() {
        app.store.search(&local_q, &accts, limit as i64)
    } else {
        app.store.list("INBOX", &accts, limit as i64)
    };
    let mut out = vec![];
    for t in threads.into_iter().take(limit) {
        if !accts.iter().any(|a| a == &t.account) {
            continue;
        }
        let body = match app.store.body(&t.account, &t.id).and_then(|j| serde_json::from_str(&j).ok()) {
            Some(v) => v,
            None => match crate::fetch_body(app, &t.account, &t.id, false).await {
                Ok(v) => v,
                Err(_) => continue,
            },
        };
        out.extend(rows_from_body(app, &t.account, &t.id, &body, &words, &fields));
        if out.len() >= limit {
            out.truncate(limit);
            break;
        }
    }
    Ok(json!(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn skip_rules() {
        assert!(skip_thread(&labels(&["INBOX", "SPAM"])));
        assert!(skip_thread(&labels(&["TRASH"])));
        assert!(skip_thread(&labels(&["INBOX", "CATEGORY_PROMOTIONS"])));
        assert!(skip_thread(&labels(&["CATEGORY_SOCIAL"])));
        assert!(!skip_thread(&labels(&["INBOX", "UNREAD"])));
        assert!(skip_file("image/png", "ii_1", Some(100 * 1024), 25 * 1024 * 1024));
        assert!(skip_file("image/jpeg", "cid", None, 25 * 1024 * 1024));
        assert!(!skip_file("image/png", "ii_1", Some(300 * 1024), 25 * 1024 * 1024));
        assert!(!skip_file("image/png", "", Some(50 * 1024), 25 * 1024 * 1024));
        assert!(!skip_file("application/pdf", "", Some(1024), 25 * 1024 * 1024));
        assert!(skip_file("application/pdf", "", Some(26 * 1024 * 1024), 25 * 1024 * 1024));
        assert!(!counts_as_failure(429, "slow down"));
        assert!(!counts_as_failure(0, "work@example.com: waiting for Gmail quota"));
        assert!(counts_as_failure(500, "backend"));
        assert!(!counts_as_failure(404, "gone"));
    }

    #[test]
    fn which_threads_are_fetched() {
        let now = 1_000 * DAY_MS;
        let inbox = labels(&["INBOX"]);
        let sent = labels(&["SENT"]);
        let pol = policy_from(&json!({"attachmentCache": {"keepDaysByAccount": {"Accounts@example.com": 180}}}), false);
        let work = pol.prefetch_since("work@example.com", now);
        let accounts = pol.prefetch_since("accounts@example.com", now);
        assert!(want_thread(&inbox, now - 400 * DAY_MS, work));
        assert!(!want_thread(&sent, now - 10 * DAY_MS, work));
        assert!(want_thread(&sent, now - 100 * DAY_MS, accounts));
        assert!(!want_thread(&sent, now - 200 * DAY_MS, accounts));
        assert!(!want_thread(&labels(&["INBOX", "SPAM"]), now, accounts));
        assert!(!want_thread(&labels(&["INBOX", "CATEGORY_PROMOTIONS"]), now, work));
    }

    #[test]
    fn eviction_order_and_day_limits() {
        let day = DAY_MS;
        let files = vec![
            EvictItem { key: "old-out".into(), last_used: 1, size: 10, in_inbox: false, missing: false, age_ms: 31 * day, keep_ms: 30 * day },
            EvictItem { key: "fresh-out".into(), last_used: 2, size: 10, in_inbox: false, missing: false, age_ms: 10 * day, keep_ms: 30 * day },
            EvictItem { key: "inbox-old".into(), last_used: 3, size: 40, in_inbox: true, missing: false, age_ms: 100 * day, keep_ms: 30 * day },
            EvictItem { key: "inbox-new".into(), last_used: 9, size: 40, in_inbox: true, missing: false, age_ms: 1 * day, keep_ms: 30 * day },
            EvictItem { key: "gone".into(), last_used: 8, size: 5, in_inbox: false, missing: true, age_ms: 0, keep_ms: 30 * day },
            EvictItem { key: "finance".into(), last_used: 4, size: 10, in_inbox: false, missing: false, age_ms: 100 * day, keep_ms: 180 * day },
        ];
        let by_age = plan_evict(&files, 10_000);
        assert!(by_age.iter().any(|k| k == "old-out"), "left the inbox over 30 days");
        assert!(by_age.iter().any(|k| k == "gone"), "deleted thread");
        assert!(!by_age.iter().any(|k| k == "fresh-out"));
        assert!(!by_age.iter().any(|k| k == "finance"), "finance account keeps 180 days");
        assert!(!by_age.iter().any(|k| k == "inbox-old"), "inbox is kept past 30 days");
        // Keepers are 100 bytes. Cap 50 drops least recently used first.
        let drop = plan_evict(&files, 50);
        assert_eq!(
            drop.iter().filter(|k| *k == "fresh-out" || *k == "inbox-old" || *k == "finance" || *k == "inbox-new").cloned().collect::<Vec<_>>(),
            vec!["fresh-out".to_string(), "inbox-old".to_string()]
        );
        assert!(!drop.iter().any(|k| k == "inbox-new"));
        assert!(!drop.iter().any(|k| k == "finance"));
        let defaults = policy_from(&json!({}), false);
        assert_eq!(defaults.keep_ms("accounts@example.com"), 30 * day);
        for days in [json!("180"), json!(180.0), json!(180)] {
            let custom = policy_from(&json!({"attachmentCache": {"keepDaysByAccount": {"accounts@example.com": days}}}), false);
            assert_eq!(custom.keep_ms("Accounts@example.com"), 180 * day);
            assert_eq!(custom.prefetch_since("accounts@example.com", 200 * day), Some(20 * day));
        }
        for days in [json!("bad"), json!(false), json!(null), json!(-1), json!(0.5)] {
            let custom = policy_from(&json!({"attachmentCache": {"keepDaysByAccount": {"accounts@example.com": days}}}), false);
            assert_eq!(custom.keep_ms("accounts@example.com"), i64::MAX);
            assert_eq!(custom.prefetch_since("accounts@example.com", 200 * day), None);
            assert_eq!(custom.keep_ms("work@example.com"), 30 * day);
        }
    }

    #[test]
    fn cache_is_on_only_for_the_sync_host() {
        assert!(cache_on(None, None, false));
        assert!(cache_on(None, Some(true), false));
        assert!(!cache_on(None, Some(false), false));
        assert!(!cache_on(None, Some(true), true), "a paired Mac does not prefetch");
        assert!(cache_on(Some(true), Some(false), true), "explicit enabled wins");
        assert!(!cache_on(Some(false), Some(true), false));
    }

    #[test]
    fn cache_path_cannot_escape() {
        let root = Path::new("/var/cache/mailview");
        let ok = cache_file(root, "work@example.com", "m1", "att_1").unwrap();
        assert!(ok.starts_with(root));
        assert!(cache_file(root, "work@example.com", "../x", "att").is_err());
        assert!(cache_file(root, "work@example.com", "m1", "/etc/passwd").is_err());
        assert!(cache_file(root, "work@example.com", "m1", "..").is_err());
        let long = "a".repeat(300);
        let hashed = cache_file(root, "work@example.com", "m1", &long).unwrap();
        assert!(hashed.starts_with(root));
        assert!(hashed.file_name().unwrap().len() <= 64);
        assert_ne!(hashed.file_name().unwrap(), long.as_str());
    }

    #[test]
    fn operators_are_not_file_name_words() {
        let (w, f) = query_words("invoice newer_than:30d has:attachment -label:spam after:2026/11/01 filename:pdf from:hdl");
        assert_eq!(w, vec!["invoice".to_string()]);
        assert_eq!(f, vec![("filename".to_string(), "pdf".to_string()), ("from".to_string(), "hdl".to_string())]);
        // A time like 10:30 in a word is still a word.
        let (w, _) = query_words("call 10:30");
        assert_eq!(w, vec!["call".to_string(), "1030".to_string()]);
    }


    #[test]
    fn quoted_and_several_file_names() {
        let (w, f) = query_words("filename:\"report.pdf\" subject:\"invoice\"");
        assert!(w.is_empty());
        assert_eq!(f, vec![("filename".to_string(), "report.pdf".to_string()), ("subject".to_string(), "invoice".to_string())]);
        let (w, f) = query_words("filename:pdf filename:docx");
        assert!(text_hit("a.docx", "", "", &w, &f));
        assert!(text_hit("b.PDF", "", "", &w, &f));
        assert!(!text_hit("c.xlsx", "", "", &w, &f));
        let (w, f) = query_words("filename:pdf from:hdl");
        assert!(!text_hit("a.pdf", "abc", "", &w, &f));
    }

    #[test]
    fn local_paths_apply_dates_or_refuse() {
        let day = 86_400_000;
        let now = 1_796_310_000_000;
        let (a, b) = local_bounds("invoice newer_than:7d has:attachment", now).unwrap();
        assert_eq!((a, b), (Some(now - 7 * day), None));
        assert!(in_bounds(now - day, (a, b)) && !in_bounds(now - 8 * day, (a, b)));
        let (a, b) = local_bounds("after:2026/11/01 before:2026-12-01", now).unwrap();
        assert_eq!(a, Some(crate::calendar::days_from_civil(2026, 11, 1) * day));
        assert_eq!(b, Some(crate::calendar::days_from_civil(2026, 12, 1) * day));
        assert!(local_bounds("label:spam", now).unwrap_err().contains("label:spam"));
        assert!(local_bounds("-label:spam", now).is_err());
        assert!(local_bounds("newer_than:soon", now).is_err());
        assert_eq!(local_bounds("from:hdl filename:pdf call 10:30", now).unwrap(), (None, None));
    }


    #[test]
    fn quotes_or_and_negation() {
        assert_eq!(tokens("from:\"Ann Lee\" filename:\"Q4 report.pdf\" x"), vec!["from:\"Ann Lee\"", "filename:\"Q4 report.pdf\"", "x"]);
        let (w, f) = query_words("subject:\"re: budget\" newer_than:7d");
        assert!(w.is_empty());
        assert_eq!(f, vec![("subject".to_string(), "re: budget".to_string())]);
        assert!(text_hit("a.pdf", "", "Re: Budget 2027", &w, &f));
        // OR and groups: Gmail applies them, nothing is filtered again.
        assert_eq!(query_words("from:alice OR from:bob newer_than:7d"), (vec![], vec![]));
        assert!(needs_gmail("filename:pdf OR filename:docx"));
        assert!(needs_gmail("(invoice)"));
        assert!(!needs_gmail("from:hdl filename:pdf"));
        let now = 1_796_310_000_000;
        for q in ["-invoice", "a OR b"] {
            assert!(local_bounds(q, now).is_err(), "{q}");
        }
        // Groups go to Gmail; on the local paths they are refused as operators or logic.
        assert!(has_logic("(newer_than:7d)") && has_logic("{a b}") && has_logic("-(a b)"));
        assert!(local_bounds("(label:spam)", now).is_err());
        // A file name with brackets is a name, not a group.
        assert!(!has_logic("Invoice (1).pdf") && !has_logic("filename:\"Invoice (1).pdf\""));
        let (w, _) = query_words("Invoice (1).pdf");
        assert_eq!(w, vec!["invoice".to_string(), "1.pdf".to_string()]);
        assert!(local_bounds("Invoice (1).pdf", now).is_ok());
        assert!(local_bounds("from:\"Ann Lee\" newer_than:1d", now).is_ok());
    }

}
