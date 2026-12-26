//! A Background LaunchAgent. Waiting needs neither a runtime nor the mail database.
use crate::gmail::{self, OAuthClient, Res, KC_SERVICE};
use crate::{conf_dir, data_dir, extras, get_accounts, slack, store, App};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::{fs::OpenOptionsExt, net::UnixStream, process::CommandExt};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

const STOP: &str = "standby.stopped";
const SIGN_INS: &str = "standby-accounts.json";
const STATUS: &str = "standby.status";
const GRACE: Duration = if cfg!(feature = "testkit") { Duration::from_millis(500) } else { Duration::from_secs(4) };
pub const LINUX: &str = "Standby is for macOS. On Linux use a systemd user service with `mailview serve` and enable lingering.";
pub static HAND_BACK: tokio::sync::Notify = tokio::sync::Notify::const_new();

fn lock(path: &Path) -> io::Result<Option<File>> {
    let file = OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(e),
    }
}

fn start(dir: &Path) -> io::Result<Option<File>> {
    let path = dir.join("app.lock");
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(file) = lock(&path)? {
            file.set_len(0)?;
            match fs::remove_file(dir.join(STOP)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => return Ok(Some(file)),
            }
        }
        if Instant::now() >= until { return Ok(None); }
        // A short probe by the waiting job must not make the app miss a login.
        std::thread::sleep(Duration::from_millis(50));
        if fs::read(&path)?.as_slice() != b"standby" {
            if let Some(file) = lock(&path)? { drop(file); continue; }
            return Ok(None);
        }
        if let Ok(mut sock) = UnixStream::connect(crate::mcp::socket_path()) {
            let _ = writeln!(sock, "{{\"handBack\":true}}");
        }
    }
}

pub fn single_instance() -> io::Result<bool> {
    let dir = data_dir();
    store::private_dir(&dir)?;
    let Some(file) = start(&dir)? else { return Ok(false) };
    // All workers and sockets are process-scoped. Never unlock while they can still run.
    std::mem::forget(file);
    Ok(true)
}

pub fn stop() -> Res<()> {
    extras::write_private(&data_dir().join(STOP), b"")
}

fn takeover(dir: &Path, free_since: &mut Option<Instant>) -> io::Result<Option<File>> {
    let Some(mut file) = lock(&dir.join("app.lock"))? else {
        *free_since = None;
        return Ok(None);
    };
    if dir.join(STOP).try_exists()? {
        *free_since = None;
        return Ok(None);
    }
    if free_since.get_or_insert_with(Instant::now).elapsed() < GRACE { return Ok(None); }
    file.write_all(b"standby")?;
    Ok(Some(file))
}

// Slack's workspace list otherwise lives only in SQLite. Publish IDs, never tokens.
// Replacing this file also signals a renewed sign-in even when accounts.json didn't change.
pub fn sign_ins_changed(app: &App) {
    if !cfg!(any(target_os = "macos", feature = "testkit")) { return; }
    let teams = slack::teams(app);
    let ids: Vec<_> = teams.iter().filter_map(|t| t["id"].as_str()).collect();
    if let Err(e) = extras::save_json(&data_dir().join(SIGN_INS), &ids) {
        eprintln!("Cannot update standby sign-ins: {e}");
    }
}

type Tokens = HashMap<String, String>;
static BACKUP: OnceLock<Tokens> = OnceLock::new();

pub fn token(account: &str) -> Option<String> {
    gmail::kc_get(KC_SERVICE, account).or_else(|| BACKUP.get()?.get(account).cloned())
}

#[derive(Default)]
struct SignIns {
    client: Option<OAuthClient>,
    tokens: Tokens,
    warning: &'static str,
}

impl SignIns {
    fn refresh(&mut self) -> Res<()> {
        let accounts = get_accounts()?;
        let teams: Vec<String> = extras::read_list(&data_dir().join(SIGN_INS))?;
        let mut missing = false;
        match gmail::load_client() {
            Ok(client) => self.client = Some(client),
            Err(_) => missing = true,
        }
        let mut old = std::mem::take(&mut self.tokens);
        let mut ready = self.client.is_some();
        let keys = accounts.iter().map(|a| format!("refresh:{}", a.email))
            .chain(teams.iter().map(|id| format!("{}{id}", slack::PREFIX)));
        for key in keys {
            let value = gmail::kc_get(KC_SERVICE, &key).or_else(|| {
                missing = true;
                old.remove(&key)
            });
            if let Some(value) = value {
                self.tokens.insert(key, value);
            } else if !slack::is_slack(&key) {
                ready = false;
            }
        }
        self.warning = if missing { "; cannot read sign-ins from the keychain" } else { "" };
        if !ready { return Err("cannot read sign-ins; unlock the login keychain".into()); }
        Ok(())
    }
}

fn stamps() -> Vec<Option<SystemTime>> {
    let mut files = vec![conf_dir().join("accounts.json"), conf_dir().join("config.json"), data_dir().join(SIGN_INS)];
    if cfg!(feature = "testkit") { files.push(crate::home().join("secrets.json")); }
    files.iter().map(|p| p.metadata().and_then(|m| m.modified()).ok()).collect()
}

fn report(text: &str) -> Res<()> {
    extras::write_private(&data_dir().join(STATUS), text.as_bytes())?;
    eprintln!("Standby: {text}");
    Ok(())
}

fn wait(dir: &Path) -> Res<(File, SignIns)> {
    let fast = cfg!(feature = "testkit") && std::env::var_os("MAILVIEW_TEST_STANDBY_FAST").is_some();
    let poll = if fast { Duration::from_millis(50) } else { Duration::from_secs(1) };
    let interval = if fast { Duration::from_millis(200) } else { Duration::from_secs(60) };
    let mut cache = SignIns::default();
    let mut free_since = None;
    let mut checked = None;
    let mut last = vec![];
    let mut ready = false;
    let mut status = String::new();
    loop {
        let check = checked.is_none_or(|at: Instant| at.elapsed() >= interval);
        let claim = if ready { takeover(dir, &mut free_since).map_err(|e| e.to_string())? } else { None };
        if check || claim.is_some() {
            let current = stamps();
            if current != last || !ready || !cache.warning.is_empty() || claim.is_some() {
                last = current;
                let result = cache.refresh();
                ready = result.is_ok();
                let next = match result {
                    Ok(()) => format!("waiting{}", cache.warning),
                    Err(e) => format!("waiting: {e}"),
                };
                if next != status { report(&next)?; status = next; }
            }
            checked = Some(Instant::now());
        }
        if let Some(file) = claim {
            if ready { return Ok((file, cache)); }
            free_since = None;
        }
        std::thread::sleep(poll);
    }
}

pub fn run() -> Res<()> {
    if !cfg!(any(target_os = "macos", feature = "testkit")) { return Err(LINUX.into()); }
    let dir = data_dir();
    store::private_dir(&dir).map_err(|e| e.to_string())?;
    let _job = lock(&dir.join("standby.lock")).map_err(|e| e.to_string())?.ok_or("Standby is already running.")?;
    let (file, cache) = wait(&dir)?;
    std::mem::forget(file);
    let _ = BACKUP.set(cache.tokens);
    if !crate::serve_core(cache.client.unwrap(), Some(cache.warning))? { return Ok(()); }
    // Replace the process image: all core threads, sockets and the close-on-exec lock
    // go away together, including Tauri's global runtime. No secret crosses exec.
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Err(std::process::Command::new(exe).args(["serve", "--standby"]).exec().to_string())
}

pub fn serving(warning: &str) -> Res<()> {
    let mut tm = unsafe { std::mem::zeroed::<libc::tm>() };
    unsafe { libc::localtime_r(&libc::time(std::ptr::null_mut()), &mut tm) };
    report(&format!("serving since {:04}-{:02}-{:02} {:02}:{:02}:{:02}{warning}",
        tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec))
}

#[tauri::command]
pub fn standby_status() -> Value {
    let supported = cfg!(any(target_os = "macos", feature = "testkit"));
    let on = extras::standby_path().exists();
    let dir = data_dir();
    let running = dir.join("standby.lock").exists() && matches!(lock(&dir.join("standby.lock")), Ok(None));
    let text = if !supported { LINUX.into() }
        else if running { fs::read_to_string(dir.join(STATUS)).unwrap_or_else(|_| "starting".into()) }
        else if on { "not running; turn standby on again".into() }
        else { "off".into() };
    json!({ "supported": supported && !crate::remote::paired_client(), "on": on, "status": text })
}

#[tauri::command]
pub fn set_standby(on: bool) -> Res<Value> {
    if cfg!(target_os = "macos") && on && crate::remote::paired_client() {
        return Err("Turn on standby on the host Mac.".into());
    }
    extras::standby_agent(on)?;
    // Bootstrap and bootout return before the process has necessarily started or stopped.
    Ok(json!({ "on": on, "status": if on { "on" } else { "off" } }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standby_lock_and_stop_marker() {
        let dir = std::env::temp_dir().join(format!("mv-lock-{}", rand::random::<u128>()));
        store::private_dir(&dir).unwrap();
        let app = start(&dir).unwrap().unwrap();
        let mut since = Some(Instant::now() - GRACE);
        assert!(takeover(&dir, &mut since).unwrap().is_none());
        assert!(since.is_none());
        drop(app);
        assert!(takeover(&dir, &mut since).unwrap().is_none());
        assert!(lock(&dir.join("app.lock")).unwrap().is_some());
        fs::write(dir.join(STOP), "").unwrap();
        since = Some(Instant::now() - GRACE);
        assert!(takeover(&dir, &mut since).unwrap().is_none());
        drop(start(&dir).unwrap().unwrap());
        assert!(!dir.join(STOP).exists());
        since = Some(Instant::now() - GRACE);
        let standby = takeover(&dir, &mut since).unwrap().unwrap();
        assert!(lock(&dir.join("app.lock")).unwrap().is_none());
        drop(standby);
        assert!(start(&dir).unwrap().is_some());
        fs::remove_dir_all(dir).unwrap();
    }
}
