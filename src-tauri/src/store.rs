//! Local cache (SQLite). It holds thread rows and recent thread bodies so the
//! list and the viewer open at once. It lives in the app data folder, never in
//! the repo. It also holds unsent mail.

use crate::mail::ThreadRow;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Mutex;

/// One finished draft save. `atts[i]` is where the file `moved[i]` is now.
pub struct SavedDraft<'a> {
    pub id: &'a str,
    pub version: &'a str,
    pub moved: &'a [crate::FwdAtt],
    pub atts: &'a [crate::FwdAtt],
}

pub struct Store {
    conn: Mutex<Connection>,
}

fn pack(labels: &[String]) -> String {
    let mut packed = String::from(" ");
    for label in labels {
        if !label.is_empty() && !label.contains(char::is_whitespace) {
            packed.push_str(label);
            packed.push(' ');
        }
    }
    packed
}
fn unpack(s: &str) -> Vec<String> {
    s.split_whitespace().map(String::from).collect()
}

const COLS: &str = "account, id, history_id, subject, from_names, snippet, date, count, labels";

/// One label change made here. `history`: None while Gmail's answer is unknown, 0 once
/// Gmail has it, then its history ID when sync meets it.
pub struct OwnLabel {
    pub mark: i64,
    pub id: String,
    pub label: String,
    pub added: bool,
    pub history: Option<i64>,
}

/// Gmail history ids are decimal u64s. True when `incoming` must not replace `stored`.
/// "9" is older than "10" (string order would say the opposite).
pub fn history_older(incoming: &str, stored: &str) -> bool {
    match (incoming.parse::<u64>(), stored.parse::<u64>()) {
        (Ok(a), Ok(b)) => a < b,
        (Err(_), Ok(_)) => true,
        _ => false,
    }
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<ThreadRow> {
    Ok(ThreadRow {
        account: r.get(0)?,
        id: r.get(1)?,
        history_id: r.get(2)?,
        subject: r.get(3)?,
        from: r.get(4)?,
        snippet: r.get(5)?,
        date: r.get(6)?,
        count: r.get(7)?,
        labels: unpack(&r.get::<_, String>(8)?),
    })
}

// An older Mailview can change fts without changing the map, even reusing
// a deleted rowid. Check the keys as well as the counts in one pass.
fn migrate_fts(c: &mut Connection) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS fts_map(account TEXT, id TEXT, rid INTEGER NOT NULL,
          PRIMARY KEY(account,id)) WITHOUT ROWID;",
    )?;
    let mapped: i64 = tx.query_row("SELECT count(*) FROM fts_map", [], |r| r.get(0))?;
    let (rows, valid): (i64, i64) = tx.query_row(
        "SELECT count(*), count(m.rid) FROM fts f
         LEFT JOIN fts_map m ON m.account=f.account AND m.id=f.id AND m.rid=f.rowid",
        [], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if mapped != valid || rows != valid {
        tx.execute("DELETE FROM fts_map", [])?;
        let inserted = tx.execute("INSERT OR IGNORE INTO fts_map SELECT account,id,rowid FROM fts", [])?;
        if inserted as i64 != rows {
            tx.execute("DELETE FROM fts WHERE rowid NOT IN (SELECT rid FROM fts_map)", [])?;
        }
    }
    tx.commit()
}

fn insert_fts(c: &Connection, account: &str, id: &str, subject: &str, people: &str, body: &str) -> rusqlite::Result<()> {
    c.prepare_cached("INSERT INTO fts(account,id,subject,people,body) VALUES(?1,?2,?3,?4,?5)")?
        .execute(params![account, id, subject, people, body])?;
    c.prepare_cached("INSERT INTO fts_map VALUES(?1,?2,?3)")?
        .execute(params![account, id, c.last_insert_rowid()])?;
    Ok(())
}

// Gmail gives an edited draft a new id. Only reuse content when every
// Gmail message id (not the Message-ID header) still matches in order.
fn relabel_body(json: &str, meta: &Value, history: &str) -> Option<String> {
    let mut body: Value = serde_json::from_str(json).ok()?;
    let cached = body.get_mut("messages")?.as_array_mut()?;
    let messages = meta["messages"].as_array()?;
    if messages.is_empty() || messages.len() != cached.len() {
        return None;
    }
    for (old, new) in cached.iter_mut().zip(messages) {
        // A copy from before the sender check has no fromOk: read it from Gmail again.
        if old["id"].as_str()? != new["id"].as_str()? || old.get("fromOk").is_none() {
            return None;
        }
        old["labelIds"] = new["labelIds"].clone();
    }
    body["historyId"] = Value::from(history);
    Some(body.to_string())
}

pub const EARLIER_SENT: &str = "The first version was sent. Open this one to send it too.";

// Relative Undo delays must not follow wall-clock corrections. The wall deadline
// is still persisted for display and for recovery after this process exits.
pub fn elapsed_ms() -> i64 {
    static START: std::sync::LazyLock<std::time::Instant> = std::sync::LazyLock::new(std::time::Instant::now);
    let ms = START.elapsed().as_millis() as i64;
    #[cfg(feature = "testkit")]
    let ms = ms + crate::testkit::send_elapsed();
    ms
}

fn migrate_sends(conn: &mut Connection) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS send_log(send_id TEXT PRIMARY KEY, sid INTEGER, state TEXT, req TEXT, at INTEGER, print TEXT);")?;
    for (table, name, spec) in [("scheduled", "claimed", "INTEGER NOT NULL DEFAULT 0"), ("scheduled", "send_id", "TEXT"), ("send_log", "print", "TEXT")] {
        if !tx.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)", [table, name], |r| r.get::<_, bool>(0))? {
            tx.execute(&format!("ALTER TABLE {table} ADD COLUMN {name} {spec}"), [])?;
        }
    }
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS draft_sends(account TEXT, draft TEXT, send_id TEXT NOT NULL, PRIMARY KEY(account,draft));
         CREATE TABLE IF NOT EXISTS handed_over(send_id TEXT PRIMARY KEY);
         CREATE INDEX IF NOT EXISTS send_log_sid ON send_log(sid);
         CREATE UNIQUE INDEX IF NOT EXISTS scheduled_id ON scheduled(send_id);
         UPDATE scheduled SET req=json_remove(req,'$.replaces') WHERE json_type(req,'$.replaces')='integer';
         UPDATE send_log SET req=json_set(req,'$.replaces',json_array(lower(hex(randomblob(16)))))
            WHERE state='taken' AND req IS NOT NULL AND json_type(req,'$.replaces') IS NOT 'array';
         UPDATE scheduled SET summary=json_set(summary,'$.attempted',send_at-172800000)
            WHERE send_id IS NULL AND (json_extract(req,'$.sendId') IS NOT NULL OR json_extract(summary,'$.tries')>0);
         UPDATE scheduled SET req=json_set(req,'$.sendId',lower(hex(randomblob(16))))
            WHERE send_id IS NULL AND json_extract(req,'$.sendId') IS NULL;
         DELETE FROM scheduled WHERE send_id IS NULL AND EXISTS(SELECT 1 FROM scheduled s
            WHERE s.sid<>scheduled.sid AND (s.send_id=json_extract(scheduled.req,'$.sendId')
               OR s.send_id IS NULL AND s.sid<scheduled.sid AND json_extract(s.req,'$.sendId')=json_extract(scheduled.req,'$.sendId')));
         UPDATE scheduled SET send_id=json_extract(req,'$.sendId') WHERE send_id IS NULL;",
    )?;
    {
        let mut old = tx.prepare("SELECT sid,req FROM scheduled WHERE json_extract(summary,'$.print') IS NULL")?;
        for row in old.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
            let (sid, raw) = row?;
            if let Ok(req) = serde_json::from_str::<crate::SendReq>(&raw) {
                tx.execute("UPDATE scheduled SET summary=json_set(summary,'$.print',?2) WHERE sid=?1", params![sid, req.fingerprint()])?;
            }
        }
    }
    let now = crate::now_ms();
    tx.execute("UPDATE scheduled SET claimed=0,send_at=min(send_at,?1) WHERE claimed=1", [now])?;
    // Check once at startup, then resume from the last completed interval.
    tx.execute("UPDATE scheduled SET summary=json_set(summary,'$.checkAt',0,
                '$.checkStart',?1-coalesce(json_extract(summary,'$.checked'),0))
                WHERE json_extract(summary,'$.uncertain')", [elapsed_ms()])?;
    tx.execute("UPDATE scheduled SET summary=json_remove(summary,'$.undoUntil'),send_at=min(send_at,?1)
                WHERE json_extract(summary,'$.undoUntil') IS NOT NULL", [now + 5000])?;
    // Expire the private copy, not the receipt. Replaying an old request (or a
    // clock jump at startup) must never resurrect delivered or cancelled mail.
    tx.execute("UPDATE send_log SET req=NULL WHERE state='taken' AND req IS NOT NULL AND at < ?1", [now - 3 * 86_400_000])?;
    tx.commit()
}

pub struct SendClaim {
    pub raw: String,
    pub summary: Value,
    pub since: Option<i64>,
}

fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir)
}

/// Only callers that own a directory (the app data and sort folders) may tighten it.
pub fn private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    create_private_dir(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn prepare_database(path: &std::path::Path) -> std::io::Result<()> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        create_private_dir(dir)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // SQLite copies the database mode when creating its journal files.
        let file = std::fs::OpenOptions::new().write(true).create(true).truncate(false).mode(0o600).open(path)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        for suffix in ["-wal", "-shm"] {
            let mut sidecar = path.as_os_str().to_owned();
            sidecar.push(suffix);
            if let Err(e) = std::fs::set_permissions(sidecar, std::fs::Permissions::from_mode(0o600)) {
                if e.kind() != std::io::ErrorKind::NotFound { return Err(e); }
            }
        }
    }
    Ok(())
}

impl Store {
    pub fn open(path: &std::path::Path) -> Result<Self, String> {
        if path != std::path::Path::new(":memory:") {
            prepare_database(path).map_err(|e| e.to_string())?;
        }
        let mut conn = Connection::open(path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS threads(account TEXT, id TEXT, history_id TEXT, subject TEXT, from_names TEXT,
               snippet TEXT, date INTEGER, count INTEGER, labels TEXT, PRIMARY KEY(account, id));
             CREATE INDEX IF NOT EXISTS threads_date ON threads(date DESC);
             CREATE INDEX IF NOT EXISTS threads_account_date ON threads(account,date DESC,id);
             CREATE TABLE IF NOT EXISTS bodies(account TEXT, id TEXT, history_id TEXT, json TEXT, PRIMARY KEY(account, id));
             CREATE TABLE IF NOT EXISTS sync(account TEXT PRIMARY KEY, history_id TEXT);
             CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(account UNINDEXED, id UNINDEXED, subject, people, body,
               tokenize='unicode61 remove_diacritics 2');
             CREATE TABLE IF NOT EXISTS contacts(email TEXT PRIMARY KEY, name TEXT, n INTEGER, last INTEGER);
             CREATE TABLE IF NOT EXISTS sent_to(email TEXT PRIMARY KEY);
             CREATE TABLE IF NOT EXISTS snoozes(account TEXT, id TEXT, until INTEGER, kind TEXT, PRIMARY KEY(account, id));
             CREATE TABLE IF NOT EXISTS scheduled(sid INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT, send_at INTEGER, req TEXT, summary TEXT);
             CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
             CREATE INDEX IF NOT EXISTS draft_writers ON kv(json_extract(v,'$.account'),json_extract(v,'$.messageId'),json_extract(v,'$.agent.name'))
               WHERE k GLOB 'draft:*' AND json_valid(v);
             CREATE TABLE IF NOT EXISTS thread_notify(account TEXT, id TEXT, mode TEXT, at INTEGER, PRIMARY KEY(account, id));
             CREATE TABLE IF NOT EXISTS own_labels(mark INTEGER, account TEXT, id TEXT, label TEXT, added INTEGER, at INTEGER, history INTEGER,
               PRIMARY KEY(account, id, label, mark));",
        )
        .map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS attachment_cache(
                account TEXT NOT NULL, message_id TEXT NOT NULL, attachment_id TEXT NOT NULL,
                thread_id TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL DEFAULT '',
                size INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL DEFAULT '',
                fetched_at INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(account, message_id, attachment_id));
             CREATE INDEX IF NOT EXISTS attachment_cache_thread ON attachment_cache(account, thread_id);
             CREATE INDEX IF NOT EXISTS attachment_cache_used ON attachment_cache(last_used_at);",
        )
        .map_err(|e| e.to_string())?;
        // Development builds stored recipient names as raw words. Only the labels
        // before _TO: are trustworthy. Mark these rows stale for the next fetch.
        conn.execute_batch(
            "BEGIN IMMEDIATE;
             UPDATE threads SET labels=substr(labels,1,instr(labels,' _TO:')), history_id=''
             WHERE NOT EXISTS (SELECT 1 FROM kv WHERE k='encoded_to_v1') AND instr(labels,' _TO:')>0;
             INSERT OR IGNORE INTO kv(k,v) VALUES('encoded_to_v1','1');
             COMMIT;",
        ).map_err(|e| e.to_string())?;
        migrate_sends(&mut conn).map_err(|e| e.to_string())?;
        migrate_fts(&mut conn).map_err(|e| e.to_string())?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    /// All of `f` or nothing. False when it was not written.
    fn write(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<()>) -> bool {
        let mut conn = self.conn.lock().unwrap();
        let result = conn.transaction().and_then(|tx| {
            f(&tx)?;
            tx.commit()
        });
        if let Err(e) = &result {
            eprintln!("Mail cache write failed: {e}");
        }
        result.is_ok()
    }

    pub fn upsert(&self, t: &ThreadRow, meta: &Value) -> bool {
        self.write(|c| {
            let key = params![t.account, t.id];
            let old: Option<String> = c.query_row("SELECT history_id FROM threads WHERE account=?1 AND id=?2", key, |r| r.get(0)).optional()?;
            // A slow prefetch must not replace a newer row or body.
            if old.as_deref().is_some_and(|h| history_older(&t.history_id, h)) {
                return Ok(());
            }
            if old.as_deref() != Some(&t.history_id) {
                let cached: Option<(String, String)> = c.query_row(
                    "SELECT history_id,json FROM bodies WHERE account=?1 AND id=?2 AND history_id<>?3",
                    params![t.account, t.id, t.history_id], |r| Ok((r.get(0)?, r.get(1)?)),
                ).optional()?;
                if let Some((history, json)) = cached {
                    if history_older(&t.history_id, &history) {
                        return Ok(());
                    }
                    if let Some(patched) = relabel_body(&json, meta, &t.history_id) {
                        c.execute("UPDATE bodies SET history_id=?3,json=?4 WHERE account=?1 AND id=?2", params![t.account, t.id, t.history_id, patched])?;
                    } else {
                        c.execute("DELETE FROM bodies WHERE account=?1 AND id=?2", key)?;
                    }
                }
            }
            c.execute(
                &format!("INSERT OR REPLACE INTO threads({COLS}) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)"),
                params![t.account, t.id, t.history_id, t.subject, t.from, t.snippet, t.date, t.count, pack(&t.labels)],
            )?;
            // A kept body has the full From, To and Cc in the index. The row has short names only.
            let n = c.execute(
                "UPDATE fts SET subject=?3, people=CASE WHEN EXISTS(SELECT 1 FROM bodies WHERE account=?1 AND id=?2) THEN people ELSE ?4 END
                 WHERE rowid=(SELECT rid FROM fts_map WHERE account=?1 AND id=?2)",
                params![t.account, t.id, t.subject, t.from],
            )?;
            if n == 0 {
                insert_fts(c, &t.account, &t.id, &t.subject, &t.from, &t.snippet)?;
            }
            Ok(())
        })
    }

    pub fn get(&self, account: &str, id: &str) -> Option<ThreadRow> {
        let c = self.conn.lock().unwrap();
        c.query_row(&format!("SELECT {COLS} FROM threads WHERE account=?1 AND id=?2"), params![account, id], row).optional().ok().flatten()
    }

    pub fn delete(&self, account: &str, id: &str) -> bool {
        self.write(|c| {
            let key = params![account, id];
            c.execute("DELETE FROM threads WHERE account=?1 AND id=?2", key)?;
            c.execute("DELETE FROM bodies WHERE account=?1 AND id=?2", key)?;
            c.execute("DELETE FROM fts WHERE rowid=(SELECT rid FROM fts_map WHERE account=?1 AND id=?2)", key)?;
            c.execute("DELETE FROM fts_map WHERE account=?1 AND id=?2", key)?;
            Ok(())
        })
    }

    pub fn list(&self, label: &str, accounts: &[String], limit: i64) -> Vec<ThreadRow> {
        if accounts.is_empty() { return vec![]; }
        // SQLite merges ordered index walks for UNION ALL. IN (...) sorts all
        // matches in a temporary tree before it can return the first screen.
        let mut sql = String::new();
        let mut p: Vec<&dyn rusqlite::ToSql> = vec![&limit];
        let pattern = format!("% {label} %");
        p.push(&pattern);
        for (i, account) in accounts.iter().enumerate() {
            if accounts[..i].contains(account) { continue; }
            if i > 0 { sql.push_str(" UNION ALL "); }
            sql.push_str(&format!("SELECT {COLS} FROM threads WHERE labels LIKE ?2 AND account=?"));
            p.push(account);
        }
        sql.push_str(" ORDER BY date DESC, account, id LIMIT ?1");
        let c = self.conn.lock().unwrap();
        let mut st = match c.prepare_cached(&sql) { Ok(s) => s, Err(_) => return vec![] };
        let rows = st.query_map(p.as_slice(), row);
        rows.map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// Threads of one account newer than `since` (ms), newest first. Used by per-account attachment windows.
    pub fn threads_since(&self, account: &str, since: i64, limit: i64) -> Vec<ThreadRow> {
        let c = self.conn.lock().unwrap();
        let mut st = match c.prepare(&format!("SELECT {COLS} FROM threads WHERE account=?1 AND date>=?2 ORDER BY date DESC LIMIT ?3")) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        st.query_map(params![account, since, limit], row).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn ids_with_label(&self, account: &str, label: &str) -> Vec<(String, i64)> {
        let c = self.conn.lock().unwrap();
        let mut st = c.prepare("SELECT id, date FROM threads WHERE account=?1 AND labels LIKE ?2").unwrap();
        st.query_map(params![account, format!("% {label} %")], |r| Ok((r.get(0)?, r.get(1)?)))
            .map(|r| r.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn set_labels(&self, account: &str, id: &str, labels: &[String]) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("UPDATE threads SET labels=?3 WHERE account=?1 AND id=?2", params![account, id, pack(labels)]);
    }

    pub fn body(&self, account: &str, id: &str) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT json FROM bodies WHERE account=?1 AND id=?2", params![account, id], |r| r.get(0)).optional().ok().flatten()
    }

    pub fn has_body(&self, account: &str, id: &str) -> bool {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT 1 FROM bodies WHERE account=?1 AND id=?2", params![account, id], |_| Ok(())).is_ok()
    }

    pub fn put_body(&self, account: &str, id: &str, history_id: &str, json: &str, text: &str, people: &str) {
        self.write(|c| {
            let mut histories = c.prepare_cached(
                "SELECT history_id FROM threads WHERE account=?1 AND id=?2
                 UNION ALL SELECT history_id FROM bodies WHERE account=?1 AND id=?2",
            )?;
            for h in histories.query_map(params![account, id], |r| r.get::<_, String>(0))? {
                if history_older(history_id, &h?) {
                    return Ok(());
                }
            }
            c.execute("INSERT OR REPLACE INTO bodies VALUES(?1,?2,?3,?4)", params![account, id, history_id, json])?;
            c.execute(
                "UPDATE fts SET body=?3, people=?4 WHERE rowid=(SELECT rid FROM fts_map WHERE account=?1 AND id=?2)",
                params![account, id, text, people],
            )?;
            Ok(())
        });
    }

    /// (ID, history ID) of the threads with no body among the newest `window` in the inbox.
    pub fn need_body(&self, account: &str, window: i64) -> Vec<(String, String)> {
        let c = self.conn.lock().unwrap();
        let mut st = c
            .prepare(
                "SELECT t.id, t.history_id FROM (
                   SELECT id, history_id FROM threads WHERE account=?1 AND labels LIKE '% INBOX %' ORDER BY date DESC, id LIMIT ?2
                 ) t WHERE NOT EXISTS (SELECT 1 FROM bodies WHERE account=?1 AND id=t.id)",
            )
            .unwrap();
        st.query_map(params![account, window], |r| Ok((r.get(0)?, r.get(1)?))).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    // Capture what the user could already see BEFORE attempting the change.
    // A thread read can be ahead of the sync worker.
    // History IDs are decimal u64s; compare by length, then lexically.
    pub fn label_cursor(&self, account: &str, id: &str) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT h FROM (
                SELECT history_id AS h FROM sync WHERE account=?1
                UNION ALL SELECT history_id FROM threads WHERE account=?1 AND id=?2
             ) WHERE h<>'' ORDER BY length(h) DESC, h DESC LIMIT 1",
            params![account, id], |r| r.get(0),
        ).optional().ok().flatten()
    }

    // Gmail's answer to a change has no history ID, and history does not say who
    // made a change. Record our own BEFORE the request, so that replay can tell
    // them from a change on another device even when the answer is lost.
    pub fn own_labels_start(&self, account: &str, id: &str, add: &[&str], remove: &[&str]) -> i64 {
        let mut mark = 0;
        self.write(|c| {
            let now = crate::now_ms();
            // Gmail does not promise history much beyond a week.
            c.execute("DELETE FROM own_labels WHERE at<?1", [now - 30 * 86_400_000])?;
            mark = c.query_row("SELECT COALESCE(MAX(mark),0)+1 FROM own_labels", [], |r| r.get(0))?;
            for (labels, added) in [(add, true), (remove, false)] {
                for label in labels {
                    c.execute("INSERT OR REPLACE INTO own_labels VALUES(?1,?2,?3,?4,?5,?6,NULL)", params![mark, account, id, label, added, now])?;
                }
            }
            Ok(())
        });
        mark
    }

    /// Some(true): Gmail has the change, so it replaces earlier ones. Some(false): Gmail
    /// never got it. None: nobody knows, so keep it beside the earlier ones.
    pub fn own_labels_end(&self, account: &str, id: &str, mark: i64, landed: Option<bool>) {
        let key = params![account, id, mark];
        self.write(|c| {
            match landed {
                Some(true) => {
                    c.execute("DELETE FROM own_labels WHERE account=?1 AND id=?2 AND mark<?3
                        AND label IN (SELECT label FROM own_labels WHERE account=?1 AND id=?2 AND mark=?3)", key)?;
                    c.execute("UPDATE own_labels SET history=0 WHERE account=?1 AND id=?2 AND mark=?3", key)?;
                }
                Some(false) => { c.execute("DELETE FROM own_labels WHERE account=?1 AND id=?2 AND mark=?3", key)?; }
                None => {}
            }
            Ok(())
        });
    }

    pub fn own_labels_seen(&self, account: &str, seen: &[OwnLabel]) {
        if seen.is_empty() { return; }
        self.write(|c| {
            for o in seen {
                c.execute("UPDATE own_labels SET history=?5 WHERE account=?1 AND id=?2 AND label=?3 AND mark=?4",
                    params![account, o.id, o.label, o.mark, o.history])?;
            }
            Ok(())
        });
    }

    /// One conversation's changes, or (without an id) those that Gmail has but sync has
    /// not met in the history yet.
    pub fn own_labels(&self, account: &str, id: Option<&str>) -> Vec<OwnLabel> {
        let c = self.conn.lock().unwrap();
        let Ok(mut st) = c.prepare_cached("SELECT mark,id,label,added,history FROM own_labels
            WHERE account=?1 AND (id=?2 OR (?2 IS NULL AND history=0))") else { return vec![] };
        st.query_map(params![account, id], |r| Ok(OwnLabel { mark: r.get(0)?, id: r.get(1)?, label: r.get(2)?, added: r.get(3)?, history: r.get(4)? }))
            .map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn sync_point(&self, account: &str) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT history_id FROM sync WHERE account=?1", params![account], |r| r.get(0)).optional().ok().flatten()
    }
    pub fn set_sync_point(&self, account: &str, h: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("INSERT OR REPLACE INTO sync VALUES(?1,?2)", params![account, h]);
    }

    pub fn forget_account(&self, account: &str) {
        self.write(|c| {
            c.execute("DELETE FROM fts WHERE rowid IN (SELECT rid FROM fts_map WHERE account=?1)", [account])?;
            c.execute("UPDATE send_log SET req=NULL WHERE state='taken' AND json_extract(req,'$.account')=?1", [account])?;
            for t in ["threads", "bodies", "sync", "fts_map", "snoozes", "attachment_cache", "thread_notify", "own_labels"] {
                c.execute(&format!("DELETE FROM {t} WHERE account=?1"), [account])?;
            }
            Ok(())
        });
    }

    /// Instant local search. Words match as prefixes; from:, to:, subject:
    /// and is:unread / is:starred / in:inbox work like in Gmail.
    pub fn search(&self, q: &str, accounts: &[String], limit: i64) -> Vec<ThreadRow> {
        let mut terms = vec![];
        let mut label_filters: Vec<&str> = vec![];
        for tok in q.split_whitespace() {
            let (col, word) = match tok.split_once(':') {
                Some(("from" | "to", w)) => ("people", w),
                Some(("subject", w)) => ("subject", w),
                Some(("is", "unread")) => { label_filters.push("UNREAD"); continue; }
                Some(("is", "starred")) => { label_filters.push("STARRED"); continue; }
                Some(("in", "inbox")) => { label_filters.push("INBOX"); continue; }
                Some(("in", "sent")) => { label_filters.push("SENT"); continue; }
                _ => ("", tok),
            };
            let clean: String = word.chars().filter(|c| c.is_alphanumeric() || *c == '@' || *c == '.' || *c == '-' || *c == '_').collect();
            for part in clean.split(|c: char| !c.is_alphanumeric()).filter(|p| !p.is_empty()) {
                let t = format!("\"{part}\"*");
                terms.push(if col.is_empty() { t } else { format!("{col}:{t}") });
            }
        }
        let c = self.conn.lock().unwrap();
        let marks = accounts.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let mut p: Vec<Box<dyn rusqlite::ToSql>> = vec![];
        let mut sql = format!("SELECT t.{} FROM threads t", COLS.replace(", ", ", t."));
        if !terms.is_empty() {
            sql.push_str(" JOIN fts f ON f.account=t.account AND f.id=t.id WHERE fts MATCH ?");
            p.push(Box::new(terms.join(" AND ")));
        } else {
            sql.push_str(" WHERE 1");
        }
        for l in &label_filters {
            sql.push_str(" AND t.labels LIKE ?");
            p.push(Box::new(format!("% {l} %")));
        }
        sql.push_str(&format!(" AND t.account IN ({marks}) AND t.labels NOT LIKE '% TRASH %' AND t.labels NOT LIKE '% SPAM %' ORDER BY t.date DESC LIMIT ?"));
        for a in accounts { p.push(Box::new(a.clone())); }
        p.push(Box::new(limit));
        let Ok(mut st) = c.prepare(&sql) else { return vec![] };
        let rows = st.query_map(rusqlite::params_from_iter(p.iter().map(|b| b.as_ref())), row);
        rows.map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn add_contacts(&self, list: &[(String, String)], when: i64) {
        let c = self.conn.lock().unwrap();
        for (name, email) in list {
            let email = email.trim().to_lowercase();
            if email.is_empty() || !email.contains('@') || email.contains("noreply") || email.contains("no-reply") { continue; }
            let _ = c.execute(
                "INSERT INTO contacts VALUES(?1,?2,1,?3) ON CONFLICT(email) DO UPDATE SET n=n+1,
                   name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE name END, last=MAX(last, excluded.last)",
                params![email, name, when],
            );
        }
    }

    /// Remember addresses this user has sent mail to. The contacts table cannot say this:
    /// people you write to are only weighted higher, and a few received mails can match that weight.
    pub fn note_sent(&self, emails: &[String]) {
        let c = self.conn.lock().unwrap();
        for email in emails {
            let email = email.trim().to_lowercase();
            if email.contains('@') {
                let _ = c.execute("INSERT OR IGNORE INTO sent_to VALUES(?1)", params![email]);
            }
        }
    }

    pub fn known_sent(&self, email: &str) -> bool {
        let email = email.trim().to_lowercase();
        if email.is_empty() {
            return false;
        }
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT 1 FROM sent_to WHERE email=?1", params![email], |_| Ok(())).optional().ok().flatten().is_some()
    }

    /// Cached message JSON, one row at a time. The callback must not touch the store (the lock is held).
    pub fn each_body_json(&self, mut f: impl FnMut(&str)) {
        let c = self.conn.lock().unwrap();
        let Ok(mut st) = c.prepare("SELECT json FROM bodies") else { return };
        let Ok(rows) = st.query_map([], |r| r.get::<_, String>(0)) else { return };
        for j in rows.flatten() {
            f(&j);
        }
    }

    pub fn contact(&self, email: &str) -> Option<(String, i64)> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT name, n FROM contacts WHERE email=?1", params![email], |r| Ok((r.get(0)?, r.get(1)?))).ok()
    }

    /// Every cached contact, for the composer dictionary. One query.
    pub fn contact_pairs(&self) -> Vec<(String, String)> {
        let c = self.conn.lock().unwrap();
        let Ok(mut st) = c.prepare("SELECT name, email FROM contacts") else { return vec![] };
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn suggest(&self, prefix: &str, limit: i64) -> Vec<(String, String)> {
        let c = self.conn.lock().unwrap();
        let p = prefix.trim().to_lowercase();
        let mut st = c.prepare("SELECT name, email FROM contacts WHERE email LIKE ?1 OR lower(name) LIKE ?2 ORDER BY n DESC, last DESC LIMIT ?3").unwrap();
        st.query_map(params![format!("{p}%"), format!("%{p}%"), limit], |r| Ok((r.get(0)?, r.get(1)?))).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn set_snooze(&self, account: &str, id: &str, until: i64, kind: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("INSERT OR REPLACE INTO snoozes VALUES(?1,?2,?3,?4)", params![account, id, until, kind]);
    }
    pub fn clear_snooze(&self, account: &str, id: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("DELETE FROM snoozes WHERE account=?1 AND id=?2", params![account, id]);
    }
    /// (account, id, until, kind), soonest first.
    pub fn snoozes(&self) -> Vec<(String, String, i64, String)> {
        let c = self.conn.lock().unwrap();
        let mut st = c.prepare("SELECT account, id, until, kind FROM snoozes ORDER BY until").unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// Notifications for one thread: "watch" or "silence". None is the default (VIP or all).
    /// Kept apart from the threads table, so a thread that leaves the cache keeps its setting.
    pub fn thread_notify(&self, account: &str, id: &str) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT mode FROM thread_notify WHERE account=?1 AND id=?2", params![account, id], |r| r.get(0)).optional().ok().flatten()
    }
    /// "default" (or any other word) removes the row.
    pub fn set_thread_notify(&self, account: &str, id: &str, mode: &str, at: i64) {
        let c = self.conn.lock().unwrap();
        if mode == "watch" || mode == "silence" {
            let _ = c.execute("INSERT OR REPLACE INTO thread_notify VALUES(?1,?2,?3,?4)", params![account, id, mode, at]);
        } else {
            let _ = c.execute("DELETE FROM thread_notify WHERE account=?1 AND id=?2", params![account, id]);
        }
    }
    /// (account, id, mode), newest change first.
    pub fn thread_notifies(&self) -> Vec<(String, String, String)> {
        let c = self.conn.lock().unwrap();
        let mut st = c.prepare("SELECT account, id, mode FROM thread_notify ORDER BY at DESC").unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    // Commit the mail before acknowledging it, and the claim before contacting Gmail.
    fn send_tx<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        let mut conn = self.conn.lock().unwrap();
        conn.pragma_update(None, "synchronous", "FULL").map_err(|e| e.to_string())?;
        let result = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).and_then(|tx| {
            let value = f(&tx)?;
            tx.commit()?;
            Ok(value)
        });
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        result.map_err(|e| e.to_string())
    }

    // Persist ownership before contacting the host. Once a request may have
    // crossed the wire, a later connection refusal isn't grounds for local fallback.
    pub fn begin_handover(&self, id: &str) -> Result<bool, String> {
        self.send_tx(|c| c.execute("INSERT OR IGNORE INTO handed_over VALUES(?1)", [id]).map(|n| n == 1))
    }

    /// The host certainly has no copy: it was off, or it refused.
    pub fn end_handover(&self, id: &str) -> Result<(), String> {
        self.send_tx(|c| c.execute("DELETE FROM handed_over WHERE send_id=?1", [id]).map(|_| ()))
    }

    // A lost local Send answer must not put a second copy on the host.
    pub fn can_schedule_on_host(&self, req: &crate::SendReq) -> Result<bool, String> {
        let Some(id) = &req.send_id else { return Ok(true) };
        let local = self.conn.lock().unwrap().query_row(
            "SELECT NULL FROM scheduled WHERE send_id=?1
             UNION ALL SELECT json_extract(req,'$.replaces[#-1]') FROM send_log WHERE send_id=?1 LIMIT 1",
            [id], |r| r.get::<_, Option<String>>(0),
        ).optional().map_err(|e| e.to_string())?;
        Ok(match local {
            None => true,
            Some(Some(token)) => req.replaces.contains(&token),
            Some(None) => false,
        })
    }

    pub fn add_scheduled(&self, req: &mut crate::SendReq, at: i64, undo: bool, since: Option<i64>) -> Result<Value, String> {
        crate::extras::embed_upload_paths(&mut req.uploads)?;
        let print = req.fingerprint();
        let preview: String = crate::mime::html_to_text(&req.html).split_whitespace().collect::<Vec<_>>().join(" ").chars().take(280).collect();
        let mut result = self.send_tx(|c| {
            let id = req.send_id.as_deref().ok_or_else(|| rusqlite::Error::InvalidParameterName("sendId".into()))?;
            let log = c.query_row(
                "SELECT sid,state,print,json_extract(req,'$.prior'),json_extract(req,'$.replaces[#-1]') FROM send_log WHERE send_id=?1", [id],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<String>>(4)?)),
            ).optional()?;
            // A lost host answer must not turn into Send now on this Mac.
            // Taking the original row for editing supplies a replacement token.
            if undo && log.is_none() && req.replaces.is_empty() && c.query_row(
                "SELECT EXISTS(SELECT 1 FROM handed_over WHERE send_id=?1)
                   AND NOT EXISTS(SELECT 1 FROM scheduled WHERE send_id=?1)", [id], |r| r.get::<_, bool>(0),
            )? {
                return Ok(Value::Null);
            }
            if let Some((sid, state, sent_print, prior, token)) = log {
                if state == "sent" {
                    return Ok(json!({ "alreadySent": true, "same": sent_print.as_ref() == Some(&print), "sendId": id }));
                }
                let prior = prior.map(|raw| serde_json::from_str::<crate::Prior>(&raw)).transpose()
                    .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
                if !token.as_ref().is_some_and(|t| req.replaces.contains(t)) {
                    return Ok(json!({ "cancelled": true, "sid": sid, "sendId": id, "token": token, "prior": prior }));
                }
                if prior.as_ref().map(|p| p.at) > req.prior.as_ref().map(|p| p.at) {
                    req.prior = prior;
                }
                c.execute("DELETE FROM send_log WHERE send_id=?1", [id])?;
            }
            let mut summary = json!({ "to": req.to, "subject": req.subject, "from": req.from, "undo": undo, "print": print, "preview": preview });
            if let Some(since) = since {
                summary["attempted"] = json!(since);
            } else if undo {
                let left = at.saturating_sub(crate::now_ms());
                if left > 0 { summary["undoUntil"] = json!(elapsed_ms() + left.min(60_000)); }
            }
            if let (Some(draft), None) = (&req.draft_id, &req.draft_message_id) {
                req.draft_message_id = c.query_row("SELECT json_extract(v,'$.messageId') FROM kv WHERE k='draft:'||?1 AND json_valid(v)",
                    [draft], |r| r.get(0)).optional()?.flatten();
            }
            let raw = serde_json::to_string(req).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
            let row = c.query_row(
                "INSERT INTO scheduled(account,send_at,req,summary,send_id) VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(send_id) DO NOTHING RETURNING sid",
                params![req.account, at, raw, summary.to_string(), id], |r| r.get::<_, i64>(0),
            ).optional()?;
            if let Some(sid) = row {
                return Ok(json!({ "sid": sid, "sendId": id, "at": at }));
            }
            c.query_row(
                "SELECT sid,send_at,json_extract(summary,'$.print'),
                    claimed OR json_extract(summary,'$.lastAttempt') IS NOT NULL OR json_extract(summary,'$.attempted') IS NOT NULL OR coalesce(json_extract(summary,'$.held'),0),
                    coalesce(json_extract(summary,'$.undo'),0),json_extract(summary,'$.undoUntil')
                 FROM scheduled WHERE send_id=?1", [id], |r| {
                    let same = r.get::<_, Option<String>>(2)?.as_ref() == Some(&print);
                    let (due, busy, sending) = (r.get::<_, i64>(1)?, r.get::<_, bool>(3)?, r.get::<_, bool>(4)?);
                    // A repeat asks for the same time. Another time is a new wish: the first time stays, and the page says so.
                    let other = undo != sending || (!undo && due != at);
                    let mut row = json!({ "sid": r.get::<_, i64>(0)?, "sendId": id, "at": due });
                    if !same || busy || other {
                        row["attempted"] = json!(true);
                        row["same"] = json!(same);
                        row["left"] = json!(0);
                        row["later"] = json!(!busy && !sending);
                    } else if let Some(until) = r.get::<_, Option<i64>>(5)? {
                        row["left"] = json!((until - elapsed_ms()).max(0));
                    }
                    Ok(row)
                },
            )
        })?;
        if result.is_null() {
            return Err("This message may already be on the host Mac. Check Send later before sending again.".into());
        }
        if let Some(deadline) = result["at"].as_i64().filter(|_| result["left"].is_null()) {
            result["left"] = json!(deadline.saturating_sub(crate::now_ms()).max(0));
        }
        Ok(result)
    }

    pub fn has_scheduled(&self, account: &str) -> Result<bool, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM scheduled WHERE account=?1)", [account], |r| r.get(0),
        ).map_err(|e| e.to_string())
    }

    pub fn scheduled(&self) -> Vec<(i64, String, i64, String)> {
        let c = self.conn.lock().unwrap();
        let mut st = c.prepare("SELECT sid,account,send_at,summary FROM scheduled ORDER BY send_at").unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn next_send(&self) -> Result<Option<(i64, i64)>, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT sid,coalesce(json_extract(summary,'$.checkAt')+?1,json_extract(summary,'$.undoUntil')+?1,send_at) AS due
             FROM scheduled WHERE claimed=0 AND (json_extract(summary,'$.checkAt') IS NOT NULL OR NOT coalesce(json_extract(summary,'$.held'),0))
             ORDER BY due LIMIT 1", [crate::now_ms() - elapsed_ms()], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(|e| e.to_string())
    }

    pub fn claim_scheduled(&self, sid: i64, now: i64) -> Result<Option<SendClaim>, String> {
        self.send_tx(|c| {
            let row = c.query_row(
                "UPDATE scheduled SET claimed=1 WHERE sid=?1 AND claimed=0
                 AND coalesce(json_extract(summary,'$.checkAt')<=?3,json_extract(summary,'$.undoUntil')<=?3,send_at<=?2)
                 AND (json_extract(summary,'$.checkAt') IS NOT NULL OR NOT coalesce(json_extract(summary,'$.held'),0))
                 RETURNING req,summary,json_extract(req,'$.prior.at')",
                params![sid, now, elapsed_ms()], |r| Ok((r.get(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?)),
            ).optional()?;
            let Some((raw, summary, prior)) = row else { return Ok(None) };
            let mut summary: Value = serde_json::from_str(&summary).unwrap_or_default();
            let since = prior.or(summary["attempted"].as_i64());
            summary["lastAttempt"] = json!(now);
            if let Some(obj) = summary.as_object_mut() { obj.remove("undoUntil"); }
            c.execute("UPDATE scheduled SET summary=?2 WHERE sid=?1", params![sid, summary.to_string()])?;
            // Keep this in memory for the result, but persist it only at the POST boundary.
            if summary["attempted"].is_null() { summary["attempted"] = json!(now); }
            Ok(Some(SendClaim { raw, summary, since }))
        })
    }

    pub fn start_post(&self, sid: i64) -> Result<(), String> {
        self.send_tx(|c| {
            let (account, draft, send_id): (String, Option<String>, String) = c.query_row(
                "SELECT account,nullif(json_extract(req,'$.draftId'),''),send_id FROM scheduled WHERE sid=?1 AND claimed=1",
                [sid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            if let Some(draft) = draft {
                let reserved = c.execute(
                    "INSERT INTO draft_sends VALUES(?1,?2,?3) ON CONFLICT(account,draft)
                     DO UPDATE SET send_id=excluded.send_id WHERE draft_sends.send_id=excluded.send_id",
                    params![account, draft, send_id],
                )?;
                if reserved == 0 {
                    let unsure: bool = c.query_row(
                        "SELECT EXISTS(SELECT 1 FROM draft_sends d JOIN scheduled s USING(send_id) WHERE d.account=?1 AND d.draft=?2
                             AND json_extract(s.summary,'$.uncertain'))
                         OR EXISTS(SELECT 1 FROM draft_sends d JOIN send_log l USING(send_id) WHERE d.account=?1 AND d.draft=?2
                             AND l.state='taken' AND json_extract(l.req,'$.prior') IS NOT NULL)",
                        [&account, &draft], |r| r.get(0))?;
                    return Ok(Err(if unsure { crate::DRAFT_UNSURE } else { crate::DRAFT_GONE }.to_string()));
                }
            }
            c.query_row(
                "UPDATE scheduled SET summary=json_set(summary,'$.attempted',json_extract(summary,'$.lastAttempt')),
                    req=CASE WHEN json_extract(req,'$.prior') IS NOT NULL THEN json_remove(req,'$.prior','$.meta.confirmedRetry') ELSE req END
                 WHERE sid=?1 AND claimed=1 AND json_extract(summary,'$.attempted') IS NULL RETURNING sid", [sid], |_| Ok(()),
            )?;
            Ok(Ok(()))
        })?
    }

    pub fn taken_attempt(&self, id: &str) -> Result<Option<(String, Option<String>)>, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT json_extract(req,'$.prior.account'),json_extract(req,'$.threadId') FROM send_log
             WHERE state='taken' AND send_id=?1 AND json_extract(req,'$.prior') IS NOT NULL",
            [id], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(|e| e.to_string())
    }

    /// Only this send may use the draft, until the user decides about the copy Gmail may have.
    pub fn reserve_draft(&self, account: &str, draft: &str, send_id: &str) -> Result<(), String> {
        self.send_tx(|c| c.execute("INSERT OR IGNORE INTO draft_sends VALUES(?1,?2,?3)", [account, draft, send_id]).map(|_| ()))
    }

    /// The composer that queued this mail has saved its draft. The version belongs to the mail if the
    /// save began before the mail was queued (`early`) or has the same content.
    /// True: the mail is already sent, so the draft can go.
    pub fn adopt_draft(&self, send_id: &str, account: &str, draft: SavedDraft, early: bool, print: &str) -> Result<bool, String> {
        self.send_tx(|c| {
            let row: Option<(i64, String)> = c.query_row(
                "SELECT sid,json_extract(req,'$.forwardAttachments') FROM scheduled
                 WHERE send_id=?1 AND account=?2 AND (?3 OR json_extract(summary,'$.print')=?4)",
                params![send_id, account, early, print], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional()?;
            if let Some((sid, files)) = row {
                let mut files: Vec<crate::FwdAtt> = serde_json::from_str(&files).unwrap_or_default();
                for f in &mut files {
                    if let Some(i) = draft.moved.iter().position(|old| (&old.message_id, &old.id) == (&f.message_id, &f.id)) {
                        *f = draft.atts[i].clone();
                    }
                }
                c.execute("UPDATE scheduled SET req=json_set(req,'$.draftId',?2,'$.draftMessageId',?3,'$.forwardAttachments',json(?4)) WHERE sid=?1",
                    params![sid, draft.id, draft.version, json!(files).to_string()])?;
                // Gmail may have the mail already, and its POST could not reserve a draft it did not know.
                c.execute("INSERT OR IGNORE INTO draft_sends SELECT ?2,?3,send_id FROM scheduled
                    WHERE sid=?1 AND (claimed OR json_extract(summary,'$.attempted') IS NOT NULL)", params![sid, account, draft.id])?;
            }
            c.query_row("SELECT EXISTS(SELECT 1 FROM send_log WHERE send_id=?1 AND state='sent' AND (?2 OR print=?3))",
                params![send_id, early, print], |r| r.get(0))
        })
    }

    /// The draft was edited after its mail was queued. It is a mail of its own now.
    pub fn release_draft(&self, account: &str, draft: &str) {
        self.write(|c| {
            c.execute("DELETE FROM draft_sends WHERE account=?1 AND draft=?2", [account, draft]).map(|_| ())
        });
    }

    // The draft (ID and version) that the sent mail came from. None means Gmail has
    // the earlier version, not the edited message.
    #[allow(clippy::type_complexity)]
    pub fn sent_scheduled(&self, sid: i64, prior: Option<&crate::Prior>) -> Result<Option<(Option<String>, Option<String>)>, String> {
        self.send_tx(|c| {
            let (id, print): (String, String) = c.query_row(
                "SELECT send_id,json_extract(summary,'$.print') FROM scheduled WHERE sid=?1 AND claimed=1",
                [sid], |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let delivered = prior.map_or(&print, |p| &p.print);
            c.execute("INSERT INTO send_log(send_id,sid,state,at,print) VALUES(?1,?2,'sent',?3,?4)", params![id, sid, crate::now_ms(), delivered])?;
            if delivered == &print {
                return c.query_row("DELETE FROM scheduled WHERE sid=?1 RETURNING json_extract(req,'$.draftId'),json_extract(req,'$.draftMessageId')",
                    [sid], |r| Ok(Some((r.get(0)?, r.get(1)?))));
            }
            let fresh = format!("{:032x}", rand::random::<u128>());
            c.execute(
                "UPDATE scheduled SET claimed=0,send_id=?2,
                    req=json_set(json_remove(req,'$.prior','$.replaces'),'$.sendId',?2),
                    summary=json_set(json_remove(summary,'$.attempted','$.lastAttempt','$.tries','$.uncertain','$.checkAt','$.checkStart','$.checked','$.rateLimited'),
                                     '$.held',json('true'),'$.error',?3)
                 WHERE sid=?1", params![sid, fresh, EARLIER_SENT],
            )?;
            // The draft holds the edited version, which may still be sent.
            c.execute("UPDATE draft_sends SET send_id=?2 WHERE send_id=?1", params![id, fresh])?;
            Ok(None)
        })
    }

    pub fn failed_scheduled(&self, sid: i64, at: i64, summary: &Value) -> Result<(), String> {
        self.send_tx(|c| {
            if summary["attempted"].is_null() {
                c.execute("DELETE FROM draft_sends WHERE (account,draft,send_id) =
                    (SELECT account,json_extract(req,'$.draftId'),send_id FROM scheduled WHERE sid=?1)", [sid])?;
            }
            c.query_row(
                "UPDATE scheduled SET claimed=0,send_at=CASE WHEN ?4 THEN send_at ELSE ?2 END,summary=?3
                 WHERE sid=?1 AND claimed=1 RETURNING sid",
                params![sid, at, summary.to_string(), summary["uncertain"] == true], |_| Ok(()),
            )
        })
    }

    pub fn send_status(&self, id: &str) -> Result<Value, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT sid,CASE WHEN json_extract(summary,'$.held') THEN 'held' WHEN json_extract(summary,'$.uncertain') THEN 'checking'
                WHEN claimed THEN 'sending'
                WHEN json_extract(summary,'$.lastAttempt') OR json_extract(summary,'$.tries') THEN 'retrying' ELSE 'waiting' END,json_extract(summary,'$.error')
             FROM scheduled WHERE send_id=?1 OR sid=(SELECT sid FROM send_log WHERE send_id=?1 AND state='sent')
             UNION ALL SELECT sid,state,NULL FROM send_log WHERE send_id=?1 LIMIT 1",
            [id], |r| Ok(json!({ "sid": r.get::<_, i64>(0)?, "state": r.get::<_, String>(1)?, "error": r.get::<_, Option<String>>(2)? })),
        ).optional().map_err(|e| e.to_string()).map(|row| row.unwrap_or_else(|| json!({ "state": "unknown", "sid": null, "error": null })))
    }

    /// Checkpoint the WAL so a clean exit does not leave scheduled sends only in the log.
    pub fn flush(&self) {
        if let Ok(c) = self.conn.lock() {
            let _ = c.execute_batch("PRAGMA wal_checkpoint(FULL);");
        }
    }

    /// Move only a waiting row. The same transaction excludes both a sender's claim
    /// and cancellation. An earlier delivery still awaiting its Sent check is not safe to move.
    pub fn reschedule_send(&self, sid: i64, at: i64) -> Result<String, String> {
        self.send_tx(|c| {
            if at <= crate::now_ms() {
                return Ok(Err("Choose a time in the future.".to_string()));
            }
            let account = c.query_row(
                "UPDATE scheduled SET send_at=?2,summary=json_remove(summary,'$.undoUntil'),
                    req=CASE WHEN json_type(req,'$.remindAt')='integer'
                        THEN json_set(req,'$.remindAt',json_extract(req,'$.remindAt')+(?2-send_at))
                        ELSE req END
                 WHERE sid=?1 AND claimed=0
                    AND json_extract(summary,'$.attempted') IS NULL
                    AND json_extract(summary,'$.lastAttempt') IS NULL
                    AND NOT coalesce(json_extract(summary,'$.held'),0)
                    AND NOT coalesce(json_extract(summary,'$.tries'),0)
                    AND json_extract(req,'$.prior') IS NULL
                    AND (json_extract(req,'$.remindAt') IS NULL
                        OR typeof(json_extract(req,'$.remindAt')+(?2-send_at))='integer')
                 RETURNING account",
                params![sid, at], |r| r.get::<_, String>(0),
            ).optional()?;
            Ok(account.ok_or_else(|| "This scheduled message changed or is no longer available. Refresh Send later.".to_string()))
        })?
    }

    /// Save the actual deadline in the replayable answer, not the time a device last displayed.
    pub fn take_scheduled(&self, sid: i64) -> Result<Value, String> {
        let raw = self.send_tx(|c| {
            let row = c.query_row(
                "DELETE FROM scheduled WHERE sid=?1 AND claimed=0 RETURNING send_id,
                 json_set(CASE WHEN json_extract(summary,'$.attempted') IS NULL OR json_extract(req,'$.prior') IS NOT NULL THEN req
                    ELSE json_set(req,'$.prior',json_object('at',json_extract(summary,'$.attempted'),
                         'print',json_extract(summary,'$.print'),'account',account)) END,
                    '$.sendAt',send_at,
                    '$.replaces',json_insert(CASE WHEN json_array_length(req,'$.replaces')>=20
                        THEN json_remove(json_extract(req,'$.replaces'),'$[0]')
                        ELSE coalesce(json_extract(req,'$.replaces'),'[]') END,'$[#]',lower(hex(randomblob(16)))))",
                [sid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            ).optional()?;
            if let Some((id, raw)) = row {
                c.execute(
                    "INSERT INTO send_log(send_id,sid,state,req,at) VALUES(?1,?2,'taken',?3,?4)",
                    params![id, sid, raw, crate::now_ms()],
                )?;
                return Ok(Ok(raw));
            }
            if c.query_row("SELECT EXISTS(SELECT 1 FROM scheduled WHERE sid=?1)", [sid], |r| r.get::<_, bool>(0))? {
                return Ok(Err("It is being sent now."));
            }
            let log = c.query_row("SELECT req FROM send_log WHERE sid=?1 AND (state='sent' OR req IS NOT NULL) ORDER BY state='taken' DESC LIMIT 1", [sid], |r| r.get::<_, Option<String>>(0)).optional()?;
            Ok(match log {
                Some(Some(raw)) => Ok(raw),
                Some(None) => Err("Already sent."),
                None => Err("Already sent or cancelled."),
            })
        })??;
        serde_json::from_str(&raw).map_err(|e| e.to_string())
    }

    /// Index cached threads that have no search entry yet (first run after an upgrade).
    pub fn reindex(&self) {
        // Release the cache lock between batches on a first install.
        let mut after = i64::MIN;
        loop {
            let mut more = false;
            self.write(|c| {
                let mut st = c.prepare_cached(
                    "SELECT t.rowid,t.account,t.id,t.subject,t.from_names,t.snippet FROM threads t
                     LEFT JOIN fts_map m ON m.account=t.account AND m.id=t.id
                     WHERE t.rowid>?1 AND m.rid IS NULL ORDER BY t.rowid LIMIT 100",
                )?;
                let batch = st.query_map([after], |r| Ok((r.get(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                for (rid, account, id, subject, people, snippet) in &batch {
                    insert_fts(c, account, id, subject, people, snippet)?;
                    after = *rid;
                }
                more = batch.len() == 100;
                Ok(())
            });
            if !more { break; }
        }
    }

    // Gmail replaces the message id on every edit. Never attribute another version
    // of the same conversation to an agent or load attachment bytes for a list row.
    pub fn mark_draft_writers(&self, rows: &mut [ThreadRow]) {
        let c = self.conn.lock().unwrap();
        let mut writer = c.prepare("SELECT json_extract(v,'$.agent.name') FROM kv
            WHERE k GLOB 'draft:*' AND json_valid(v) AND json_extract(v,'$.account')=?1 AND json_extract(v,'$.messageId')=?2").unwrap();
        for row in rows {
            let name = row.labels.iter().filter_map(|l| l.strip_prefix("_DRAFT:")).find_map(|id| {
                writer.query_row(params![row.account, id], |r| r.get::<_, String>(0)).ok()
            });
            if let Some(name) = name { row.labels.push(format!("_DRAFT_BY:{name}")); }
        }
    }

    pub fn kv_get(&self, k: &str) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT v FROM kv WHERE k=?1", params![k], |r| r.get(0)).optional().ok().flatten()
    }
    pub fn kv_set(&self, k: &str, v: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("INSERT OR REPLACE INTO kv VALUES(?1,?2)", params![k, v]);
    }
    pub fn kv_del(&self, k: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("DELETE FROM kv WHERE k=?1", params![k]);
    }

    pub fn att_get(&self, account: &str, message_id: &str, attachment_id: &str) -> Option<AttStored> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT account, message_id, attachment_id, thread_id, filename, mime, size, path, fetched_at, last_used_at, fails
             FROM attachment_cache WHERE account=?1 AND message_id=?2 AND attachment_id=?3",
            params![account, message_id, attachment_id],
            att_row,
        )
        .optional()
        .ok()
        .flatten()
    }
    pub fn att_upsert(&self, r: &AttStored) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute(
            "INSERT OR REPLACE INTO attachment_cache VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![r.account, r.message_id, r.attachment_id, r.thread_id, r.filename, r.mime, r.size, r.path, r.fetched_at, r.last_used_at, r.fails],
        );
    }
    pub fn att_touch(&self, account: &str, message_id: &str, attachment_id: &str, now: i64) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute(
            "UPDATE attachment_cache SET last_used_at=?4 WHERE account=?1 AND message_id=?2 AND attachment_id=?3",
            params![account, message_id, attachment_id, now],
        );
    }
    /// Count a prefetch failure. Returns the new count. A quota wait must not call this.
    pub fn att_fail(&self, account: &str, message_id: &str, attachment_id: &str, thread_id: &str) -> i64 {
        let c = self.conn.lock().unwrap();
        let n: i64 = c
            .query_row("SELECT fails FROM attachment_cache WHERE account=?1 AND message_id=?2 AND attachment_id=?3", params![account, message_id, attachment_id], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0)
            + 1;
        let _ = c.execute(
            "INSERT INTO attachment_cache(account, message_id, attachment_id, thread_id, fails) VALUES(?1,?2,?3,?4,?5)
             ON CONFLICT(account, message_id, attachment_id) DO UPDATE SET fails=fails+1, thread_id=CASE WHEN thread_id='' THEN excluded.thread_id ELSE thread_id END",
            params![account, message_id, attachment_id, thread_id, n],
        );
        n
    }
    pub fn att_all(&self) -> Vec<AttStored> {
        let c = self.conn.lock().unwrap();
        let mut st = match c.prepare("SELECT account, message_id, attachment_id, thread_id, filename, mime, size, path, fetched_at, last_used_at, fails FROM attachment_cache") {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        st.query_map([], att_row).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }
    pub fn att_for_account(&self, account: &str, thread_id: &str) -> Vec<AttStored> {
        let c = self.conn.lock().unwrap();
        let (sql, thread) = if thread_id.is_empty() {
            ("SELECT account, message_id, attachment_id, thread_id, filename, mime, size, path, fetched_at, last_used_at, fails FROM attachment_cache WHERE account=?1 ORDER BY last_used_at DESC", "")
        } else {
            ("SELECT account, message_id, attachment_id, thread_id, filename, mime, size, path, fetched_at, last_used_at, fails FROM attachment_cache WHERE account=?1 AND thread_id=?2 ORDER BY last_used_at DESC", thread_id)
        };
        let mut st = match c.prepare(sql) { Ok(s) => s, Err(_) => return vec![] };
        let rows = if thread.is_empty() {
            st.query_map(params![account], att_row)
        } else {
            st.query_map(params![account, thread], att_row)
        };
        rows.map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }
    pub fn att_paths_for_thread(&self, account: &str, thread_id: &str) -> Vec<String> {
        let c = self.conn.lock().unwrap();
        let mut st = match c.prepare("SELECT path FROM attachment_cache WHERE account=?1 AND thread_id=?2 AND path<>''") { Ok(s) => s, Err(_) => return vec![] };
        st.query_map(params![account, thread_id], |r| r.get(0)).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default()
    }
    pub fn att_delete(&self, account: &str, message_id: &str, attachment_id: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("DELETE FROM attachment_cache WHERE account=?1 AND message_id=?2 AND attachment_id=?3", params![account, message_id, attachment_id]);
    }
    pub fn att_delete_thread(&self, account: &str, thread_id: &str) {
        let c = self.conn.lock().unwrap();
        let _ = c.execute("DELETE FROM attachment_cache WHERE account=?1 AND thread_id=?2", params![account, thread_id]);
    }
}

/// One row of the attachment prefetch cache. The file lives under the cache dir; Gmail is not touched when this is removed.
#[derive(Clone, Debug)]
pub struct AttStored {
    pub account: String,
    pub message_id: String,
    pub attachment_id: String,
    pub thread_id: String,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub path: String,
    pub fetched_at: i64,
    pub last_used_at: i64,
    pub fails: i64,
}
fn att_row(r: &rusqlite::Row) -> rusqlite::Result<AttStored> {
    Ok(AttStored {
        account: r.get(0)?,
        message_id: r.get(1)?,
        attachment_id: r.get(2)?,
        thread_id: r.get(3)?,
        filename: r.get(4)?,
        mime: r.get(5)?,
        size: r.get(6)?,
        path: r.get(7)?,
        fetched_at: r.get(8)?,
        last_used_at: r.get(9)?,
        fails: r.get(10)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mail(id: &str) -> crate::SendReq {
        serde_json::from_value(json!({
            "account":"me@example.com", "from":"me@example.com", "to":"reader@example.com",
            "subject":"Plans", "html":"See you soon", "sendId":id
        })).unwrap()
    }

    #[test]
    fn rescheduling_changes_only_the_time_and_absolute_reminder() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let at = crate::now_ms() + 600_000;
        let mut req = mail("move");
        req.from = "work@example.com".into();
        req.remind_at = Some(at + 86_400_000);
        req.uploads.push(crate::extras::Upload { filename: "notes.txt".into(), data: Some("aGk=".into()), ..Default::default() });
        req.meta = json!({"body":"Hi\n", "mode":"reply"});
        let sid = s.add_scheduled(&mut req, at, false, None).unwrap()["sid"].as_i64().unwrap();
        let stored = || s.conn.lock().unwrap().query_row(
            "SELECT account, send_at, req, summary, send_id FROM scheduled WHERE sid=?1", [sid],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?))
        ).unwrap();
        let mut expected = stored();
        assert!(s.reschedule_send(sid, crate::now_ms()).is_err());
        assert_eq!(stored(), expected);
        for next in [at + 60_000, at - 30_000] {
            assert_eq!(s.reschedule_send(sid, next).unwrap(), req.account);
            req.remind_at = Some(next + 86_400_000);
            expected.1 = next;
            expected.2 = serde_json::to_string(&req).unwrap();
            assert_eq!(stored(), expected);
            assert_eq!(s.next_send().unwrap(), Some((sid, next)));
        }
        s.take_scheduled(sid).unwrap();
        assert!(s.reschedule_send(sid, at).is_err());
        assert!(s.scheduled().is_empty());
    }

    #[test]
    fn cancellation_from_a_stale_list_replays_the_rescheduled_time() {
        let host = Store::open(std::path::Path::new(":memory:")).unwrap();
        let at = crate::now_ms() + 600_000;
        host.add_scheduled(&mut mail("stale"), at, false, None).unwrap();
        let (sid, _, displayed, _) = host.scheduled().remove(0);
        let changed = at + 7 * 3_600_000;
        host.reschedule_send(sid, changed).unwrap();
        let cancelled = host.take_scheduled(sid).unwrap();
        assert_ne!(cancelled["sendAt"], displayed);
        assert_eq!(cancelled["sendAt"], changed);
        assert_eq!(cancelled["sendId"], "stale");
        assert_eq!(host.take_scheduled(sid).unwrap(), cancelled);
        let mut undo: crate::SendReq = serde_json::from_value(cancelled.clone()).unwrap();
        let restored = host.add_scheduled(&mut undo, cancelled["sendAt"].as_i64().unwrap(), false, None).unwrap();
        assert_eq!(restored["at"], changed);
    }

    #[test]
    fn rescheduling_refuses_a_claim_attempt_hold_or_unresolved_prior_send() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let at = crate::now_ms() + 600_000;
        let mut req = mail("claimed");
        let sid = s.add_scheduled(&mut req, at, false, None).unwrap()["sid"].as_i64().unwrap();
        let claim = s.claim_scheduled(sid, at).unwrap().unwrap();
        assert!(s.reschedule_send(sid, at + 1).is_err());
        assert_eq!(claim.raw, serde_json::to_string(&req).unwrap());
        s.failed_scheduled(sid, at, &claim.summary).unwrap();
        assert!(s.reschedule_send(sid, at + 2).is_err());
        let mut retry: crate::SendReq = serde_json::from_value(s.take_scheduled(sid).unwrap()).unwrap();
        let next = s.add_scheduled(&mut retry, at, false, None).unwrap()["sid"].as_i64().unwrap();
        assert!(s.reschedule_send(next, at + 3).is_err());
        assert_eq!(s.next_send().unwrap(), Some((next, at)));
        let retry_claim = s.claim_scheduled(next, at).unwrap().unwrap();
        assert_eq!(retry_claim.raw, serde_json::to_string(&retry).unwrap());
        s.failed_scheduled(next, at, &json!({"held":true})).unwrap();
        assert!(s.reschedule_send(next, at + 4).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn database_and_live_journals_are_private_on_create_and_reopen() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("mv-modes-{}", rand::random::<u128>()));
        let path = dir.join("cache.db");
        let store = Store::open(&path).unwrap();
        store.kv_set("test", "value");
        let modes = [(&dir, 0o700), (&path, 0o600), (&dir.join("cache.db-wal"), 0o600), (&dir.join("cache.db-shm"), 0o600)];
        for (file, expected) in modes {
            assert_eq!(std::fs::metadata(file).unwrap().permissions().mode() & 0o777, expected);
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(expected | 0o044)).unwrap();
        }
        private_dir(&dir).unwrap();
        let reopened = Store::open(&path).unwrap();
        for (file, expected) in modes {
            assert_eq!(std::fs::metadata(file).unwrap().permissions().mode() & 0o777, expected);
        }
        drop((store, reopened));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migrate_claim_crash_and_recover() {
        let dir = std::env::temp_dir().join(format!("mv-claim-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cache.db");
        let old = Connection::open(&path).unwrap();
        old.execute_batch("CREATE TABLE scheduled(sid INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT, send_at INTEGER, req TEXT, summary TEXT)").unwrap();
        let mut req = mail("old");
        req.send_id = None;
        old.execute("INSERT INTO scheduled VALUES(1,?1,10,?2,'{}')", params![req.account, serde_json::to_string(&req).unwrap()]).unwrap();
        // An older build could queue one message twice. Two rows with one ID must not stop the app.
        for sid in [2, 3] {
            old.execute("INSERT INTO scheduled VALUES(?1,?2,900000,?3,'{}')", params![sid, req.account, serde_json::to_string(&mail("twice")).unwrap()]).unwrap();
        }
        drop(old);
        let a = Store::open(&path).unwrap();
        assert_eq!(a.scheduled().iter().map(|r| r.0).collect::<Vec<_>>(), [1, 2]);
        a.take_scheduled(2).unwrap();
        let b = Store::open(&path).unwrap();
        let claim = a.claim_scheduled(1, 10).unwrap().unwrap();
        let id = serde_json::from_str::<crate::SendReq>(&claim.raw).unwrap().send_id.unwrap();
        assert_eq!(claim.since, None);
        assert!(b.claim_scheduled(1, 12).unwrap().is_none());
        assert_eq!(b.take_scheduled(1).unwrap_err(), "It is being sent now.");
        assert_eq!(b.send_status(&id).unwrap()["state"], "sending");
        a.start_post(1).unwrap();
        drop((a, b));
        let a = Store::open(&path).unwrap();
        let recovered = a.claim_scheduled(1, 20).unwrap().unwrap();
        assert!(a.start_post(1).is_err());
        assert_eq!(recovered.raw, claim.raw);
        assert_eq!(recovered.since, Some(10));
        assert!(a.sent_scheduled(1, None).unwrap().is_some());
        assert!(a.scheduled().is_empty());
        assert_eq!(a.take_scheduled(1).unwrap_err(), "Already sent.");
        assert_eq!(a.send_status(&id).unwrap()["state"], "sent");
        assert_eq!(a.add_scheduled(&mut mail(&id), 30, true, None).unwrap(), json!({"alreadySent":true,"same":true,"sendId":id}));
        drop(a);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn repeated_submission_and_take_keep_one_copy() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut req = mail("same");
        let first = s.add_scheduled(&mut req, 10, true, None).unwrap();
        let row = s.add_scheduled(&mut req, 20, true, None).unwrap();
        assert_eq!(first["sid"], row["sid"]);
        assert_eq!(row["at"], 10);
        let sid = row["sid"].as_i64().unwrap();
        assert_eq!(s.scheduled().len(), 1);
        assert!(s.claim_scheduled(sid, 9).unwrap().is_none());
        let got = s.take_scheduled(sid).unwrap();
        assert_eq!(got["html"], req.html);
        assert_eq!(s.take_scheduled(sid).unwrap(), got);
        assert!(s.scheduled().is_empty());
        assert_eq!(s.send_status("same").unwrap()["state"], "taken");
        let cancelled = s.add_scheduled(&mut req, 30, true, None).unwrap();
        assert_eq!(cancelled["cancelled"], true);
        assert_eq!(cancelled["token"], got["replaces"][0]);
        req.replaces.push("wrong".into());
        assert_eq!(s.add_scheduled(&mut req, 30, true, None).unwrap()["cancelled"], true);
        assert!(s.scheduled().is_empty());
        req = serde_json::from_value(got).unwrap();
        let again = s.add_scheduled(&mut req, 30, true, None).unwrap()["sid"].as_i64().unwrap();
        assert_ne!(again, sid);
        assert!(s.take_scheduled(sid).is_err());
        assert_eq!(s.send_status("same").unwrap()["state"], "waiting");
        let mut claim = s.claim_scheduled(again, 30).unwrap().unwrap();
        assert_eq!(claim.since, None);
        assert_eq!(s.add_scheduled(&mut req, 50, true, None).unwrap()["at"], 30);
        claim.summary["tries"] = json!(1);
        claim.summary["error"] = json!("Offline");
        s.failed_scheduled(again, 40, &claim.summary).unwrap();
        assert_eq!(s.next_send().unwrap(), Some((again, 40)));
        assert_eq!(s.send_status("same").unwrap()["state"], "retrying");
        let mut retry = s.claim_scheduled(again, 40).unwrap().unwrap();
        assert_eq!(retry.since, Some(30));
        retry.summary["held"] = json!(true);
        s.failed_scheduled(again, 40, &retry.summary).unwrap();
        assert_eq!(s.next_send().unwrap(), None);
        assert_eq!(s.send_status("same").unwrap()["state"], "held");
        assert!(s.has_scheduled(&req.account).unwrap());
        let got = s.take_scheduled(again).unwrap();
        assert_eq!(got, s.take_scheduled(again).unwrap());
        req = serde_json::from_value(got).unwrap();
        assert!(!s.has_scheduled(&req.account).unwrap());
        let sid = s.add_scheduled(&mut req, 60, true, None).unwrap()["sid"].as_i64().unwrap();
        assert_eq!(s.add_scheduled(&mut req, 70, true, None).unwrap()["at"], 60);
        assert_eq!(s.claim_scheduled(sid, 70).unwrap().unwrap().since, Some(30));
    }

    #[test]
    fn replay_cannot_overwrite_a_correction_after_take() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut a = mail("immutable");
        let sid = s.add_scheduled(&mut a, 10, true, None).unwrap()["sid"].as_i64().unwrap();
        let mut b: crate::SendReq = serde_json::from_value(s.take_scheduled(sid).unwrap()).unwrap();
        b.html = "B".into();
        let sid = s.add_scheduled(&mut b, 20, true, None).unwrap()["sid"].as_i64().unwrap();
        let replay = s.add_scheduled(&mut a, 30, true, None).unwrap();
        assert_eq!(replay["attempted"], true);
        assert_eq!(replay["same"], false);
        assert_eq!(replay["at"], 20);
        let claim = s.claim_scheduled(sid, 20).unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&claim.raw).unwrap()["html"], "B");
    }

    #[test]
    fn another_time_for_a_queued_send_reports_the_first_time() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut req = mail("tomorrow");
        s.add_scheduled(&mut req, 1000, false, None).unwrap();
        assert!(s.add_scheduled(&mut req, 1000, false, None).unwrap().get("attempted").is_none());
        for (at, undo) in [(7000, false), (5, true)] {
            let row = s.add_scheduled(&mut req, at, undo, None).unwrap();
            assert_eq!((&row["attempted"], &row["same"], &row["later"], &row["at"], &row["left"]),
                (&json!(true), &json!(true), &json!(true), &json!(1000), &json!(0)));
        }
        let mut now = mail("now");
        s.add_scheduled(&mut now, 5, true, None).unwrap();
        let row = s.add_scheduled(&mut now, 7000, false, None).unwrap();
        assert_eq!((&row["attempted"], &row["later"]), (&json!(true), &json!(false)));
    }

    #[test]
    fn undo_on_the_paired_mac_can_schedule_back_on_the_host() {
        let host = Store::open(std::path::Path::new(":memory:")).unwrap();
        let local = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut mail = mail("round-trip");
        let sid = host.add_scheduled(&mut mail, 1, false, None).unwrap()["sid"].as_i64().unwrap();
        let mut from_host: crate::SendReq = serde_json::from_value(host.take_scheduled(sid).unwrap()).unwrap();
        let local_sid = local.add_scheduled(&mut from_host, 2, true, None).unwrap()["sid"].as_i64().unwrap();
        assert_eq!(local_sid, sid);
        assert!(!local.can_schedule_on_host(&from_host).unwrap());
        let mut undo: crate::SendReq = serde_json::from_value(local.take_scheduled(local_sid).unwrap()).unwrap();
        assert!(!local.can_schedule_on_host(&from_host).unwrap());
        assert!(local.can_schedule_on_host(&undo).unwrap());
        assert_eq!(undo.replaces.len(), 2);
        assert_ne!(undo.replaces[0], undo.replaces[1]);
        assert_eq!(host.add_scheduled(&mut undo, 3, false, None).unwrap()["at"], 3);
    }

    #[test]
    fn round_trip_preserves_the_newer_uncertain_attempt() {
        let host = Store::open(std::path::Path::new(":memory:")).unwrap();
        let local = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut original = mail("newer");
        let sid = host.add_scheduled(&mut original, 1, false, None).unwrap()["sid"].as_i64().unwrap();
        let first = host.claim_scheduled(sid, 2).unwrap().unwrap();
        host.failed_scheduled(sid, 3, &first.summary).unwrap();
        let mut edit: crate::SendReq = serde_json::from_value(host.take_scheduled(sid).unwrap()).unwrap();
        edit.html = "Edited on the paired Mac".into();
        let sid = local.add_scheduled(&mut edit, 4, true, None).unwrap()["sid"].as_i64().unwrap();
        let next = local.claim_scheduled(sid, 5).unwrap().unwrap();
        assert_eq!(next.since, Some(2));
        local.start_post(sid).unwrap();
        local.failed_scheduled(sid, 6, &next.summary).unwrap();
        let mut taken: crate::SendReq = serde_json::from_value(local.take_scheduled(sid).unwrap()).unwrap();
        assert!(local.can_schedule_on_host(&taken).unwrap());
        let sid = host.add_scheduled(&mut taken, 7, false, None).unwrap()["sid"].as_i64().unwrap();
        let check = host.claim_scheduled(sid, 8).unwrap().unwrap();
        assert_eq!(check.since, Some(5));
        let queued: crate::SendReq = serde_json::from_str(&check.raw).unwrap();
        assert_eq!(queued.prior.as_ref().unwrap().print, edit.fingerprint());
        assert!(host.sent_scheduled(sid, queued.prior.as_ref()).unwrap().is_some());
        assert!(host.scheduled().is_empty());
    }

    #[test]
    fn take_keeps_only_the_newest_twenty_safe_tokens() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut source = serde_json::to_value(mail("limit")).unwrap();
        for invalid in ["", "unsafe\\n", &"x".repeat(65)] {
            source["replaces"] = json!([invalid]);
            assert!(serde_json::from_value::<crate::SendReq>(source.clone()).is_err());
        }
        source["replaces"] = json!((0..21).map(|n| n.to_string()).collect::<Vec<_>>());
        let mut req: crate::SendReq = serde_json::from_value(source).unwrap();
        assert_eq!(req.replaces[0], "1");
        let sid = s.add_scheduled(&mut req, 1, true, None).unwrap()["sid"].as_i64().unwrap();
        let got = s.take_scheduled(sid).unwrap();
        assert_eq!(got["replaces"][0], "2");
        assert_eq!(got["replaces"][18], "20");
        assert_eq!(got["replaces"].as_array().unwrap().len(), 20);
    }

    #[test]
    fn edited_uncertain_send_moves_to_another_mac_without_losing_the_first_attempt() {
        let host = Store::open(std::path::Path::new(":memory:")).unwrap();
        let local = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut first = mail("moved");
        let sid = host.add_scheduled(&mut first, 1, false, None).unwrap()["sid"].as_i64().unwrap();
        let claim = host.claim_scheduled(sid, 2).unwrap().unwrap();
        host.failed_scheduled(sid, 3, &claim.summary).unwrap();
        let mut edit: crate::SendReq = serde_json::from_value(host.take_scheduled(sid).unwrap()).unwrap();
        assert_eq!(edit.prior.as_ref().unwrap().print, first.fingerprint());
        edit.html = "Keep this revision".into();
        edit.draft_id = Some("draft".into());
        let sid = local.add_scheduled(&mut edit, 4, true, None).unwrap()["sid"].as_i64().unwrap();
        let claim = local.claim_scheduled(sid, 5).unwrap().unwrap();
        assert_eq!(claim.since, Some(2));
        let attempted = serde_json::from_str::<crate::SendReq>(&claim.raw).unwrap();
        assert!(local.sent_scheduled(sid, attempted.prior.as_ref()).unwrap().is_none());
        assert_eq!(local.send_status("moved").unwrap(), json!({"state":"held","sid":sid,"error":EARLIER_SENT}));
        assert_eq!(local.next_send().unwrap(), None);
        assert_eq!(local.add_scheduled(&mut first, 6, false, None).unwrap()["same"], true);
        assert_eq!(local.add_scheduled(&mut edit, 6, true, None).unwrap()["same"], false);
        let held = local.take_scheduled(sid).unwrap();
        assert_eq!(held, local.take_scheduled(sid).unwrap());
        assert_eq!(held["html"], edit.html);
        assert_eq!(held["draftId"], "draft");
        assert_ne!(held["sendId"], "moved");
        assert!(held.get("prior").is_none());
        let mut revised: crate::SendReq = serde_json::from_value(held).unwrap();
        let next = local.add_scheduled(&mut revised, 7, true, None).unwrap()["sid"].as_i64().unwrap();
        assert_eq!(local.claim_scheduled(next, 7).unwrap().unwrap().since, None);
    }

    #[test]
    fn a_missed_prior_check_records_the_new_version_before_posting() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut req = mail("edited");
        req.prior = Some(crate::Prior { at: 1, print: req.fingerprint(), account: req.account.clone() });
        req.html = "Second version".into();
        let sid = s.add_scheduled(&mut req, 2, false, None).unwrap()["sid"].as_i64().unwrap();
        let claim = s.claim_scheduled(sid, 3).unwrap().unwrap();
        assert_eq!(claim.since, Some(1));
        s.start_post(sid).unwrap();
        s.failed_scheduled(sid, 4, &claim.summary).unwrap();
        let taken = s.take_scheduled(sid).unwrap();
        assert_eq!(taken["prior"]["print"], req.fingerprint());
        let mut again: crate::SendReq = serde_json::from_value(taken).unwrap();
        let sid = s.add_scheduled(&mut again, 5, true, None).unwrap()["sid"].as_i64().unwrap();
        s.claim_scheduled(sid, 6).unwrap().unwrap();
        assert!(s.sent_scheduled(sid, again.prior.as_ref()).unwrap().is_some());
        assert!(s.scheduled().is_empty());
    }

    #[test]
    fn receipt_matches_the_version_that_arrived_not_the_first_button_press() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut a = mail("one");
        let mut b = a.clone();
        b.html = "B".into();
        b.forward_attachments.push(serde_json::from_value(json!({"filename":"plan.pdf","messageId":"m1","id":"a1","mimeType":"application/pdf"})).unwrap());
        b.uploads.push(serde_json::from_value(json!({"filename":"note","data":"YWJj"})).unwrap());
        let sid = s.add_scheduled(&mut b, 10, true, None).unwrap()["sid"].as_i64().unwrap();
        s.claim_scheduled(sid, 11).unwrap().unwrap();
        assert_eq!(s.add_scheduled(&mut a, 12, true, None).unwrap()["same"], false);
        s.sent_scheduled(sid, None).unwrap();
        b.forward_attachments[0].id = "a2".into();
        b.forward_attachments[0].message_id = "m2".into();
        b.draft_id = Some("saved".into());
        b.meta = json!({"text":"new metadata"});
        b.remind_at = Some(77);
        assert_eq!(s.add_scheduled(&mut b, 13, true, None).unwrap()["same"], true);
        assert_eq!(s.add_scheduled(&mut a, 13, false, None).unwrap()["same"], false);
        b.uploads[0].data = Some("ZGVm".into());
        assert_eq!(s.add_scheduled(&mut b, 13, false, None).unwrap()["same"], false);
        assert!(s.scheduled().is_empty());
    }

    #[test]
    fn undo_time_is_measured_on_the_queue_clock() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let before = crate::now_ms();
        let at = before + 5000;
        let mut req = mail("clock");
        let first = s.add_scheduled(&mut req, at, true, None).unwrap();
        let again = s.add_scheduled(&mut req, at + 60000, true, None).unwrap();
        assert_eq!(first["sid"], again["sid"]);
        assert_eq!(again["at"], at);
        assert!(again.get("attempted").is_none());
        let left = again["left"].as_i64().unwrap();
        // `left` is on the monotonic clock: it can differ from the wall clock by rounding and slewing.
        assert!((at - crate::now_ms() - 500..=5000).contains(&left), "{left}");
        assert_eq!(s.add_scheduled(&mut mail("expired"), 1, true, None).unwrap()["left"], 0);
    }

    #[test]
    fn delayed_and_scheduled_mail_keep_file_bytes_when_the_source_changes() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let path = std::env::temp_dir().join(format!("mv-upload-{}.txt", std::process::id()));
        for undo in [true, false] {
            std::fs::write(&path, "abc").unwrap();
            let mut req = mail(if undo { "undo" } else { "later" });
            req.uploads.push(serde_json::from_value(json!({"filename":"note.txt","path":path})).unwrap());
            let sid = s.add_scheduled(&mut req, 1, undo, None).unwrap()["sid"].as_i64().unwrap();
            std::fs::write(&path, "replacement").unwrap();
            let copy = s.take_scheduled(sid).unwrap();
            assert!(copy["uploads"][0]["path"].is_null());
            assert_eq!(copy["uploads"][0]["data"], "YWJj");
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_log_write_rolls_back_and_only_the_private_copy_expires() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let sid = s.add_scheduled(&mut mail("new"), 1, true, None).unwrap()["sid"].as_i64().unwrap();
        s.claim_scheduled(sid, 2).unwrap().unwrap();
        s.conn.lock().unwrap().execute_batch("CREATE TRIGGER reject BEFORE INSERT ON send_log BEGIN SELECT RAISE(ABORT,'full'); END;").unwrap();
        assert!(s.sent_scheduled(sid, None).is_err());
        assert_eq!(s.send_status("new").unwrap()["state"], "sending");
        s.conn.lock().unwrap().execute_batch("DROP TRIGGER reject; INSERT INTO send_log VALUES('old',99,'taken','{}',1,NULL)").unwrap();
        s.sent_scheduled(sid, None).unwrap();
        migrate_sends(&mut s.conn.lock().unwrap()).unwrap();
        assert_eq!(s.send_status("old").unwrap()["state"], "taken");
        assert!(s.take_scheduled(99).is_err());
        assert_eq!(s.add_scheduled(&mut mail("old"), 1, true, None).unwrap()["cancelled"], true);
        assert_eq!(s.send_status("new").unwrap()["state"], "sent");
    }

    #[test]
    fn history_ids_compare_as_numbers() {
        assert!(history_older("9", "10"));
        assert!(history_older("10", "11"));
        assert!(!history_older("11", "10"));
        assert!(!history_older("11", "11"));
        // A missing incoming id is not newer than a real one.
        assert!(history_older("", "10"));
        assert!(!history_older("10", ""));
    }

    fn row(h: &str) -> ThreadRow {
        ThreadRow {
            account: "a@example.com".into(),
            id: "t1".into(),
            history_id: h.into(),
            subject: h.into(),
            from: "Ann".into(),
            snippet: h.into(),
            date: 1,
            count: 1,
            labels: vec!["INBOX".into()],
        }
    }

    #[test]
    fn warm_only_recent_mail_and_merge_accounts_by_date() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let a = "a@example.org".to_string();
        let b = "b@example.org".to_string();
        for (account, id, date) in [(&a, "old", 1), (&a, "recent", 3), (&a, "new", 4), (&b, "recent", 5)] {
            let mail = ThreadRow { account: account.clone(), id: id.into(), date, ..row("1") };
            assert!(s.upsert(&mail, &Value::Null));
        }
        s.put_body(&a, "new", "1", "{}", "ready", "");
        assert_eq!(s.need_body(&a, 2), [("recent".into(), "1".into())]);
        let inbox = s.list("INBOX", &[a.clone(), b.clone(), b], 3);
        assert_eq!(inbox.iter().map(|r| r.date).collect::<Vec<_>>(), [5, 4, 3]);
        assert_eq!(s.list("INBOX", std::slice::from_ref(&a), 1)[0].id, "new");

        // Mail of the same moment keeps its order when one of the threads is written again.
        for (id, history) in [("tie-a", "1"), ("tie-b", "1"), ("tie-a", "2")] {
            assert!(s.upsert(&ThreadRow { account: a.clone(), id: id.into(), date: 9, ..row(history) }, &Value::Null));
        }
        assert_eq!(s.list("INBOX", std::slice::from_ref(&a), 2).iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["tie-a", "tie-b"]);
        let c = s.conn.lock().unwrap();
        let mut st = c.prepare("EXPLAIN QUERY PLAN SELECT * FROM threads WHERE labels LIKE ?2 AND account=?3
            UNION ALL SELECT * FROM threads WHERE labels LIKE ?2 AND account=?4 ORDER BY date DESC, account, id LIMIT ?1").unwrap();
        let plan: Vec<String> = st.query_map(params![1, "% INBOX %", "a", "b"], |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(!plan.iter().any(|step| step.contains("TEMP B-TREE")), "{plan:?}");
    }

    #[test]
    fn recipients_cannot_add_cached_labels() {
        let meta = json!({"id":"t1", "historyId":"5", "messages":[{
            "labelIds":["SENT"], "payload":{"headers":[{"name":"To",
            "value":"A INBOX TRASH <alex@example.com>, Ann Lee <ann@example.org>"}]}
        }]});
        let mut mail = crate::mail::row_from_meta("work@example.com", &meta).unwrap();
        mail.labels.push("_BAD:\tUNREAD".into());
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        assert!(s.upsert(&mail, &meta));
        let labels = s.get(&mail.account, &mail.id).unwrap().labels;
        assert!(labels.iter().any(|l| l == "SENT"));
        assert!(!labels.iter().any(|l| matches!(l.as_str(), "INBOX" | "TRASH" | "UNREAD")));
        let to = labels.iter().find_map(|l| l.strip_prefix("_TO:")).unwrap();
        assert_eq!(urlencoding::decode(to).unwrap(), "A INBOX TRASH, Ann Lee");
    }

    #[test]
    fn older_fetch_does_not_replace_a_newer_row_or_body() {
        let path = std::env::temp_dir().join(format!("mv-hist-{}-{}.db", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        let _ = std::fs::remove_file(&path);
        let s = Store::open(&path).unwrap();
        s.upsert(&row("100"), &Value::Null);
        s.put_body("a@example.com", "t1", "100", "{\"historyId\":\"100\"}", "new", "Ann");
        s.upsert(&row("90"), &Value::Null);
        s.put_body("a@example.com", "t1", "90", "{\"historyId\":\"90\"}", "old", "Ann");
        let kept = s.get("a@example.com", "t1").unwrap();
        assert_eq!(kept.history_id, "100");
        assert_eq!(kept.subject, "100");
        assert!(s.body("a@example.com", "t1").unwrap().contains("100"));
        s.upsert(&row("110"), &Value::Null);
        assert_eq!(s.get("a@example.com", "t1").unwrap().history_id, "110");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn old_index_migrates_and_recovers_after_an_older_build() {
        let path = std::env::temp_dir().join(format!("mv-fts-{}.db", rand::random::<u64>()));
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE threads(account TEXT,id TEXT,history_id TEXT,subject TEXT,from_names TEXT,
                   snippet TEXT,date INTEGER,count INTEGER,labels TEXT,PRIMARY KEY(account,id));
                 CREATE VIRTUAL TABLE fts USING fts5(account UNINDEXED,id UNINDEXED,subject,people,body,
                   tokenize='unicode61 remove_diacritics 2');
                 WITH RECURSIVE t(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM t WHERE i<3200)
                 INSERT INTO threads SELECT 'a@example.test','t'||i,'1','topic'||i,'Test','snippet',i,1,' INBOX ' FROM t;
                 INSERT INTO fts SELECT account,id,subject,from_names,'searchable' FROM threads WHERE date<=3000;",
            ).unwrap();
        }
        let accounts = ["a@example.test".to_owned(), "b@example.test".to_owned()];
        {
            let s = Store::open(&path).unwrap();
            s.reindex();
            s.reindex();
            assert_eq!(s.search("topic", &accounts, 4000).len(), 3200);
            assert_eq!(s.search("searchable", &accounts, 4000).len(), 3000);
        }
        // Same counts, but a rowid was reused by another account, and
        // a thread was removed and reinserted at a different rowid.
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "DELETE FROM fts WHERE rowid IN (1,2);
                 INSERT INTO threads VALUES('b@example.test','t1','1','other','Test','other',1,1,' INBOX ');
                 INSERT INTO fts(rowid,account,id,subject,people,body) VALUES(1,'b@example.test','t1','other','Test','untouched');
                 INSERT INTO fts VALUES('a@example.test','t2','topic2','Test','retained');",
            ).unwrap();
        }
        {
            let s = Store::open(&path).unwrap();
            s.reindex();
            let mut r = s.get(&accounts[0], "t1").unwrap();
            r.subject = "revision".into();
            s.upsert(&r, &Value::Null);
            s.put_body(&r.account, "t1", "1", "{}", "revised", "Test");
            assert_eq!(s.search("revised", &accounts, 10)[0].account, accounts[0]);
            assert_eq!(s.search("retained", &accounts, 10).len(), 1);
            assert_eq!(s.search("topic", &accounts, 4000).len(), 3199);
            assert_eq!(s.search("untouched", &accounts, 10)[0].account, accounts[1]);
            s.delete(&accounts[0], "t2");
            s.forget_account(&accounts[0]);
            assert_eq!(s.search("untouched", &accounts, 10).len(), 1);
            let c = s.conn.lock().unwrap();
            for table in ["fts", "fts_map"] {
                assert_eq!(c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap(), 1);
            }
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn labels_follow_each_message_but_new_replies_and_draft_ids_drop_the_body() {
        use crate::mail::{row_from_meta, thread_full};
        use serde_json::json;
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let account = "a@example.test";
        let upsert = |t: &Value| s.upsert(&row_from_meta(account, t).unwrap(), t);
        let old = json!({"id":"t", "historyId":"9", "messages":[
            {"id":"first","labelIds":["INBOX","UNREAD"],"payload":{"mimeType":"text/plain","body":{"data":"dGV4dA"}}},
            {"id":"draft","labelIds":["DRAFT"]}
        ]});
        let full = thread_full(account, &old);
        let mut new = old.clone();
        new["historyId"] = json!("10");
        new["messages"][0]["labelIds"] = json!(["STARRED"]);
        new["messages"][1]["labelIds"] = json!(["DRAFT","INBOX"]);
        upsert(&old);
        s.put_body(account, "t", "9", &full.to_string(), "text", "Bea bea@example.test");
        upsert(&new);
        upsert(&old);
        // Still found by a recipient after a star.
        assert_eq!(s.search("to:bea", &[account.to_owned()], 10).len(), 1);
        s.put_body(account, "t", "9", &full.to_string(), "stale", "");
        let body: Value = serde_json::from_str(&s.body(account, "t").unwrap()).unwrap();
        assert_eq!(body, thread_full(account, &new));
        let history: String = s.conn.lock().unwrap().query_row("SELECT history_id FROM bodies", [], |r| r.get(0)).unwrap();
        assert_eq!(history, "10");
        assert!(s.need_body(account, 1).is_empty());
        // A newer full response can land before its metadata.
        s.put_body(account, "t", "12", &json!({"historyId":"12","messages":new["messages"]}).to_string(), "text", "");
        new["historyId"] = json!("11");
        upsert(&new);
        assert_eq!(s.get(account, "t").unwrap().history_id, "10");
        assert_eq!(serde_json::from_str::<Value>(&s.body(account, "t").unwrap()).unwrap()["historyId"], "12");
        new["historyId"] = json!("13");
        new["messages"][1]["id"] = json!("edited");
        upsert(&new);
        assert!(s.body(account, "t").is_none());
        s.put_body(account, "t", "13", &thread_full(account, &new).to_string(), "text", "");
        new["historyId"] = json!("14");
        new["messages"].as_array_mut().unwrap().push(json!({"id":"reply"}));
        upsert(&new);
        assert!(s.body(account, "t").is_none());
        s.put_body(account, "t", "14", &thread_full(account, &new).to_string(), "text", "");
        new["historyId"] = json!("15");
        new["messages"].as_array_mut().unwrap().remove(0);
        upsert(&new);
        assert!(s.body(account, "t").is_none());
    }

    #[test]
    fn thread_notify_survives_a_reopen_and_default_clears_it() {
        let path = std::env::temp_dir().join(format!("mv-tn-{}-{}.db", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        let _ = std::fs::remove_file(&path);
        {
            let s = Store::open(&path).unwrap();
            assert_eq!(s.thread_notify("a@example.com", "t1"), None);
            s.set_thread_notify("a@example.com", "t1", "watch", 1);
            s.set_thread_notify("a@example.com", "t2", "silence", 2);
            s.set_thread_notify("b@example.com", "t1", "silence", 3);
            // The thread row leaving the cache does not drop the setting.
            s.upsert(&row("100"), &Value::Null);
            s.delete("a@example.com", "t1");
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.thread_notify("a@example.com", "t1").as_deref(), Some("watch"));
        assert_eq!(s.thread_notify("a@example.com", "t2").as_deref(), Some("silence"));
        assert_eq!(s.thread_notify("b@example.com", "t1").as_deref(), Some("silence"), "same id, other account: its own row");
        assert_eq!(s.thread_notifies().len(), 3);
        s.set_thread_notify("a@example.com", "t1", "silence", 4);
        assert_eq!(s.thread_notify("a@example.com", "t1").as_deref(), Some("silence"));
        assert_eq!(s.thread_notifies()[0], ("a@example.com".to_string(), "t1".to_string(), "silence".to_string()));
        s.set_thread_notify("a@example.com", "t1", "default", 5);
        assert_eq!(s.thread_notify("a@example.com", "t1"), None);
        s.forget_account("b@example.com");
        assert_eq!(s.thread_notify("b@example.com", "t1"), None);
        assert_eq!(s.thread_notifies(), vec![("a@example.com".to_string(), "t2".to_string(), "silence".to_string())]);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn attachment_fail_counts_and_stops_at_three_rows() {
        let path = std::env::temp_dir().join(format!("mv-att-{}-{}.db", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        let _ = std::fs::remove_file(&path);
        let s = Store::open(&path).unwrap();
        assert_eq!(s.att_fail("a@example.com", "m", "id", "t"), 1);
        assert_eq!(s.att_fail("a@example.com", "m", "id", "t"), 2);
        assert_eq!(s.att_get("a@example.com", "m", "id").unwrap().fails, 2);
        s.att_upsert(&AttStored {
            account: "a@example.com".into(), message_id: "m".into(), attachment_id: "id".into(), thread_id: "t".into(),
            filename: "a.pdf".into(), mime: "application/pdf".into(), size: 3, path: "/tmp/a".into(),
            fetched_at: 1, last_used_at: 2, fails: 0,
        });
        assert_eq!(s.att_get("a@example.com", "m", "id").unwrap().fails, 0);
        s.att_touch("a@example.com", "m", "id", 9);
        assert_eq!(s.att_get("a@example.com", "m", "id").unwrap().last_used_at, 9);
        let _ = std::fs::remove_file(&path);
    }
}
