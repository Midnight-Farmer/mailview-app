//! Reliability and workflow extras: launch at login, dock badge, notifications,
//! an offline queue, mute and block, waiting-for-reply, labels, the person
//! panel (with optional people notes), file attachments and the settings file.

use crate::features::label_id;
use crate::gmail::Res;
use crate::mail::ThreadRow;
use crate::{accounts, config, home, known, modify_thread, now_ms, App};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const MUTE_LABEL: &str = "Mailview/Muted";
/// A cache-only marker: the newest message in the thread is one you sent.
pub const LAST_SENT: &str = "_LAST_SENT";

fn conf_path() -> std::path::PathBuf {
    crate::conf_dir().join("config.json")
}
pub fn email_of(from: &str) -> String {
    crate::mail::addresses(from).into_iter().next().map(|(_, e)| e.to_lowercase()).unwrap_or_default()
}
fn list_of(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(|s| s.trim().to_lowercase())).filter(|s| !s.is_empty()).collect()
}
/// Network or temporary Gmail failure before submission. An uncertain send
/// is handled separately by the receipt worker, not by offline replay.
pub fn is_offline(msg: &str) -> bool {
    msg.starts_with("Network") || msg.contains("Gmail did not answer") || msg.contains("error sending request") || gmail_5xx(msg)
}
fn gmail_5xx(msg: &str) -> bool {
    msg.starts_with("Gmail (") && msg.split("): ").nth(1).map(|r| r.starts_with('5')).unwrap_or(false)
}

// ---------------- settings file ----------------

const SETTINGS_KEYS: [&str; 16] = ["hideFromAll", "replySignatures", "displayName", "waitingMaxDays", "splits", "vip", "blocked", "notify", "waitingDays", "backfillPages", "quotaPerMinute", "vaultPeople", "theme", "attachmentCache", "sort", "sortHost"];

/// Every config writer reads and edits the latest object under the same lock.
pub fn update_config<T>(edit: impl FnOnce(&mut Map<String, Value>) -> Res<T>) -> Res<T> {
    update_config_at(&conf_path(), edit)
}

fn update_config_at<T>(path: &std::path::Path, edit: impl FnOnce(&mut Map<String, Value>) -> Res<T>) -> Res<T> {
    static CONFIG_WRITE: Mutex<()> = Mutex::new(());
    let _lock = CONFIG_WRITE.lock().map_err(|_| "Restart Mailview before saving settings.")?;
    let mut map = match std::fs::File::open(path) {
        Ok(file) => {
            let value: Value = serde_json::from_reader(std::io::BufReader::new(file))
                .map_err(|e| format!("Cannot read config.json. Fix the JSON object before saving settings: {e}"))?;
            let Value::Object(map) = value else {
                return Err("Cannot save settings. config.json must contain a JSON object.".into());
            };
            map
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
        Err(e) => return Err(format!("Cannot read config.json: {e}")),
    };
    let result = edit(&mut map)?;
    save_json(path, &map)?;
    Ok(result)
}

/// Only an absent file means first use. A broken list must never be saved back empty.
pub fn read_list<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Res<Vec<T>> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => return Ok(vec![]),
        Err(_) => return Err(format!("Cannot read {name}. Check its permissions or restore it from a backup.")),
    };
    serde_json::from_reader(std::io::BufReader::new(file))
        .map_err(|_| format!("Cannot read {name}. Fix the JSON list or restore it from a backup."))
}

pub fn save_json(path: &std::path::Path, value: &(impl Serialize + ?Sized)) -> Res<()> {
    let mut data = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    data.push(b'\n');
    write_private(path, &data)
}

pub fn write_private(path: &std::path::Path, data: &[u8]) -> Res<()> {
    use std::io::Write;
    let dir = path.parent().ok_or("Missing folder.")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create the folder: {e}"))?;
    let tmp = dir.join(format!(".mailview-{:032x}.tmp", rand::random::<u128>()));
    let mut opts = std::fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp).map_err(|e| format!("Cannot create a temporary file: {e}"))?;
    let save = || -> std::io::Result<()> {
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    };
    if let Err(e) = save() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Cannot save {}: {e}", path.file_name().unwrap_or_default().to_string_lossy()));
    }
    Ok(())
}

pub fn get_settings() -> Value {
    let mut c = match config() {
        Value::Object(m) => Value::Object(m),
        _ => json!({}),
    };
    c["autostart"] = json!(autostart_on());
    c["vaultPeopleResolved"] = json!(vault_dir(&c));
    c["sortPolicies"] = Value::Object(accounts().into_iter().map(|a| {
        let status = crate::sort::policy_status(&c["sort"], &a.email);
        (a.email, status)
    }).collect());
    c
}

/// Patch a single field. Only the three independently edited groups merge nested keys.
fn patch_field(map: &mut Map<String, Value>, key: &str, value: &Value, nested: bool) {
    match value {
        Value::Null => { map.remove(key); }
        Value::Object(changes) if nested => {
            let field = map.entry(key).or_insert_with(|| json!({}));
            if !field.is_object() {
                *field = json!({});
            }
            let Value::Object(fields) = field else { unreachable!() };
            for (k, v) in changes {
                patch_field(fields, k, v, true);
            }
        }
        _ => { map.insert(key.into(), value.clone()); }
    }
}

fn patch_settings(map: &mut Map<String, Value>, patch: &Value) -> Res<()> {
    for (k, v) in patch.as_object().into_iter().flatten() {
        if k == "autostart" {
            set_autostart(v.as_bool().unwrap_or(false))?;
        } else if SETTINGS_KEYS.contains(&k.as_str()) {
            patch_field(map, k, v, matches!(k.as_str(), "sort" | "replySignatures" | "attachmentCache"));
        }
    }
    Ok(())
}

pub fn set_settings(app: &App, patch: &Value) -> Res<Value> {
    update_config(|map| patch_settings(map, patch))?;
    app.clear_send_as();
    update_badge(app);
    Ok(get_settings())
}

fn edit_list<T>(key: &str, edit: impl FnOnce(&mut Vec<String>) -> T) -> Res<T> {
    update_config(|c| {
        let mut list = list_of(c.get(key).unwrap_or(&Value::Null));
        let result = edit(&mut list);
        c.insert(key.into(), json!(list));
        Ok(result)
    })
}

fn add_to_list(key: &str, email: &str) -> Res<()> {
    let e = email.trim().to_lowercase();
    edit_list(key, |list| {
        if !e.is_empty() && !list.contains(&e) {
            list.push(e);
        }
    })
}

// ---------------- launch at login ----------------

#[cfg(target_os = "macos")]
fn agent_path() -> std::path::PathBuf {
    home().join("Library/LaunchAgents/com.dawsonschrader.mailview.plist")
}
#[cfg(not(target_os = "macos"))]
fn agent_path() -> std::path::PathBuf {
    let config = if cfg!(feature = "testkit") { None } else { std::env::var_os("XDG_CONFIG_HOME") };
    config.map(std::path::PathBuf::from).unwrap_or_else(|| home().join(".config")).join("autostart/mailview.desktop")
}

pub fn autostart_on() -> bool {
    agent_path().exists()
}

fn app_exe() -> String {
    let installed = home().join("Applications/Mailview.app/Contents/MacOS/mailview");
    let cur = std::env::current_exe().ok().map(|p| p.display().to_string()).unwrap_or_default();
    // The installed app wins. A dev binary or a build bundle (target/…/Mailview.app) must not take over the login item.
    if installed.is_file() {
        return installed.display().to_string();
    }
    if cur.contains("Mailview.app/Contents/MacOS/") {
        return cur;
    }
    if !cur.is_empty() { cur } else { installed.display().to_string() }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// LaunchAgent body. The binary is the direct child, with `--background`.
/// `open -g -b` exits as soon as it has started the app, so launchd would be watching
/// `open`, not Mailview, and KeepAlive would not restart a crash.
pub fn launch_agent_body(exe: &str) -> String {
    let exe = xml_escape(exe);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\"><dict>\n\
  <key>Label</key><string>com.dawsonschrader.mailview</string>\n\
  <key>ProgramArguments</key><array><string>{exe}</string><string>--background</string></array>\n\
  <key>RunAtLoad</key><true/>\n\
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n\
</dict></plist>\n"
    )
}

/// True when an existing login item is the old `open` job, or has no crash-only KeepAlive.
pub fn plist_needs_rewrite(body: &str) -> bool {
    let crash_only = body.contains("<key>KeepAlive</key>") && body.contains("<key>SuccessfulExit</key>") && body.contains("<false/>");
    !crash_only || body.contains("/usr/bin/open")
}

pub fn set_autostart(on: bool) -> Res<()> {
    let p = agent_path();
    if !on {
        let _ = std::fs::remove_file(&p);
        return Ok(());
    }
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    let body = launch_agent_body(&app_exe());
    #[cfg(not(target_os = "macos"))]
    let body = {
        let exe = app_exe();
        format!("[Desktop Entry]\nType=Application\nName=Mailview\nExec=\"{exe}\" --background\nX-GNOME-Autostart-enabled=true\n")
    };
    std::fs::write(&p, body).map_err(|e| e.to_string())
}

const STANDBY: &str = "com.dawsonschrader.mailview.standby";

pub fn standby_path() -> std::path::PathBuf {
    home().join(format!("Library/LaunchAgents/{STANDBY}.plist"))
}

fn standby_body(exe: &str) -> String {
    let exe = xml_escape(exe);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\"><dict>\n\
  <key>Label</key><string>{STANDBY}</string>\n\
  <key>LimitLoadToSessionType</key><string>Background</string>\n\
  <key>ProgramArguments</key><array><string>{exe}</string><string>serve</string><string>--standby</string></array>\n\
  <key>KeepAlive</key><true/>\n\
</dict></plist>\n"
    )
}

pub fn standby_agent(on: bool) -> Res<()> {
    use std::os::unix::fs::PermissionsExt;
    if !cfg!(target_os = "macos") || cfg!(feature = "testkit") { return Err(crate::standby::LINUX.into()); }
    let path = standby_path();
    let domain = format!("user/{}", unsafe { libc::getuid() });
    let service = format!("{domain}/{STANDBY}");
    let launch = |args: &[&str]| std::process::Command::new("/bin/launchctl").args(args)
        .output().map(|out| out.status.success()).map_err(|e| e.to_string());
    if launch(&["print", &service])? {
        if on && path.is_file() { return Ok(()); }
        if !launch(&["bootout", &service])? { return Err("Could not stop standby. Try again on the host Mac.".into()); }
    }
    if !on {
        return match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    write_private(&path, standby_body(&app_exe()).as_bytes())?;
    let start = || -> Res<()> {
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).map_err(|e| e.to_string())?;
        if !launch(&["bootstrap", &domain, path.to_str().ok_or("Invalid LaunchAgent path.")?])? {
            return Err("Could not start standby. Check Login Items in System Settings and try again.".into());
        }
        Ok(())
    };
    start().inspect_err(|_| { let _ = std::fs::remove_file(path); })
}

#[test]
fn standby_plist() {
    let body = standby_body("/Example & Test/Mailview");
    assert!(body.contains("<key>Label</key><string>com.dawsonschrader.mailview.standby</string>"));
    assert!(body.contains("<key>LimitLoadToSessionType</key><string>Background</string>"));
    assert!(body.contains("<key>ProgramArguments</key><array><string>/Example &amp; Test/Mailview</string><string>serve</string><string>--standby</string></array>"));
    assert!(body.contains("<key>KeepAlive</key><true/>"));
    assert!(!body.contains("EnvironmentVariables") && !body.contains("secret") && !body.contains("token"));
}

/// Launch at login is already on, but the plist is the old one (no crash-only KeepAlive).
/// Off stays off. Linux has no LaunchAgent.
pub fn ensure_keepalive() {
    #[cfg(target_os = "macos")]
    if autostart_on() {
        let body = std::fs::read_to_string(agent_path()).unwrap_or_default();
        if plist_needs_rewrite(&body) {
            let _ = set_autostart(true);
        }
    }
}

/// First start: turn on launch at login once, so snoozes and send later never miss.
pub fn first_run(app: &App) {
    if app.store.kv_get("autostart:init").is_none() {
        let _ = set_autostart(true);
        app.store.kv_set("autostart:init", "1");
    }
    ensure_keepalive();
}

// ---------------- dock badge and notifications ----------------

/// Accounts left out of "All inboxes", the badge and notifications. Search still covers them.
pub fn hidden_from_all() -> Vec<String> {
    list_of(&config()["hideFromAll"])
}

pub fn update_badge(app: &App) {
    app.handle.badge(|| {
        let hidden = hidden_from_all();
        let accts: Vec<String> = accounts().into_iter().map(|a| a.email).filter(|e| !hidden.contains(&e.to_lowercase())).collect();
        app.store.list("INBOX", &accts, 5000).iter().filter(|r| r.labels.iter().any(|l| l == "UNREAD")).count() as i64
    });
}

pub fn notify(app: &App, title: &str, body: &str) {
    app.handle.notify(title, body);
}

/// Notifications for one thread. Default follows the `notify` setting (VIPs or all).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadNotify {
    Default,
    /// Tell about every new message in this thread, also when the sender is not a VIP.
    Watch,
    /// Never tell about this thread, also when a VIP writes. The mail still lands in the inbox.
    Silence,
}

impl ThreadNotify {
    pub fn parse(s: &str) -> Option<ThreadNotify> {
        match s.trim().to_lowercase().as_str() {
            "default" | "" => Some(ThreadNotify::Default),
            "watch" => Some(ThreadNotify::Watch),
            "silence" => Some(ThreadNotify::Silence),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadNotify::Default => "default",
            ThreadNotify::Watch => "watch",
            ThreadNotify::Silence => "silence",
        }
    }
    fn stored(v: Option<String>) -> ThreadNotify {
        v.as_deref().and_then(ThreadNotify::parse).unwrap_or(ThreadNotify::Default)
    }
}

/// What to do with one new inbox thread after a sync.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arrival {
    /// The sender is blocked: trash it.
    Trash,
    /// The thread is muted: take it out of the inbox, no notice.
    Archive,
    Notify,
    /// Leave it in the inbox, no notice.
    Quiet,
}

/// Block wins, then mute (both act on the mail itself), then the `notify` mode "off".
/// Then the thread's own setting: silence never tells, watch always tells.
/// Default is as before: "all" tells (a hidden account only for VIPs), "vip" tells only for VIPs.
pub fn arrival_action(blocked: bool, muted: bool, mode: &str, hidden: bool, vip: bool, thread: ThreadNotify) -> Arrival {
    if blocked {
        return Arrival::Trash;
    }
    if muted {
        return Arrival::Archive;
    }
    if mode == "off" {
        return Arrival::Quiet;
    }
    let tell = match thread {
        ThreadNotify::Silence => false,
        ThreadNotify::Watch => true,
        ThreadNotify::Default => match mode {
            // A hidden account tells only about VIPs.
            "all" if !hidden => true,
            _ => vip,
        },
    };
    if tell { Arrival::Notify } else { Arrival::Quiet }
}

/// New inbox mail after a sync: apply block and mute, then notify (VIPs, or all, or the thread's own setting).
pub async fn on_arrivals(app: &App, account: &str, arrived: Vec<(ThreadRow, String)>) {
    if arrived.is_empty() {
        return;
    }
    let cfg = config();
    let blocked = list_of(&cfg["blocked"]);
    let vip = list_of(&cfg["vip"]);
    let mode = cfg["notify"].as_str().unwrap_or("vip").to_string();
    let hidden = list_of(&cfg["hideFromAll"]).contains(&account.to_lowercase());
    let muted = label_id(app, account, MUTE_LABEL, false).await.ok().flatten();
    for (row, from) in arrived {
        let sender = email_of(&from);
        let is_blocked = !sender.is_empty() && blocked.contains(&sender);
        let is_muted = muted.as_ref().map(|m| row.labels.contains(m)).unwrap_or(false);
        let per = ThreadNotify::stored(app.store.thread_notify(account, &row.id));
        match arrival_action(is_blocked, is_muted, &mode, hidden, vip.contains(&sender), per) {
            Arrival::Trash => {
                let _ = modify_thread(app, account, &row.id, vec![], vec![], Some(true), None).await;
            }
            Arrival::Archive => {
                let _ = modify_thread(app, account, &row.id, vec![], vec!["INBOX".into()], None, None).await;
            }
            Arrival::Notify => {
                let who = crate::mail::short_name(&from);
                notify(app, &who, &format!("{}\n{}", row.subject, row.snippet.chars().take(120).collect::<String>()));
            }
            Arrival::Quiet => {}
        }
    }
    let _ = app.handle.emit("changed", account);
}

// ---------------- notifications for one thread (watch, silence) ----------------

/// `account|id` → "watch" or "silence". Threads at the default are not listed.
pub fn thread_notify_map(app: &App) -> std::collections::HashMap<String, String> {
    app.store.thread_notifies().into_iter().map(|(a, id, mode)| (format!("{a}|{id}"), mode)).collect()
}

/// Set it on this Mac only. The host's remote command and the paired Mac's local copy use this.
pub fn set_thread_notify_here(app: &App, account: &str, id: &str, mode: &str) -> Res<ThreadNotify> {
    known(account)?;
    crate::gmail::check_id(id)?;
    let m = ThreadNotify::parse(mode).ok_or("Notifications for a thread are watch, silence or default.")?;
    app.store.set_thread_notify(account, id, m.as_str(), now_ms());
    // The list marks on every window (also the phone page, which gets "changed") read it again.
    let _ = app.handle.emit("changed", account);
    Ok(m)
}

/// A paired Mac and the host Mac notify independently, so both keep a copy.
/// If the host Mac does not answer, this Mac keeps the setting and `host` says what failed.
pub async fn set_thread_notify(app: &App, account: &str, id: &str, mode: &str) -> Res<Value> {
    let m = set_thread_notify_here(app, account, id, mode)?;
    let mut out = json!({ "account": account, "thread_id": id, "mode": m.as_str() });
    if crate::remote::paired_client() {
        let host = crate::remote::host_label();
        out["host"] = match crate::remote::invoke_host("set_thread_notify", &json!({ "account": account, "id": id, "mode": m.as_str() })).await {
            Ok(_) => json!({ "ok": true, "name": host }),
            Err(e) => json!({ "ok": false, "name": host, "error": e }),
        };
    }
    Ok(out)
}

/// The account that has this thread in the local cache, for a caller that gave only the id.
pub fn account_of_thread(app: &App, id: &str) -> Res<String> {
    let hits: Vec<String> = accounts().into_iter().map(|a| a.email).filter(|e| app.store.get(e, id).is_some() || app.store.thread_notify(e, id).is_some()).collect();
    match hits.as_slice() {
        [one] => Ok(one.clone()),
        [] => Err(format!("Thread {id} is not in the local cache. Give the account too.")),
        _ => Err(format!("Thread {id} is in more than one account ({}). Give the account too.", hits.join(", "))),
    }
}

// ---------------- offline queue ----------------

static OPS: Mutex<()> = Mutex::new(());

static OP_N: AtomicU64 = AtomicU64::new(1);
static FLUSHING: AtomicBool = AtomicBool::new(false);

fn in_flight_set() -> &'static Mutex<HashSet<String>> {
    static F: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    F.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn new_op_id() -> String {
    format!("{}-{}", now_ms(), OP_N.fetch_add(1, Ordering::Relaxed))
}

fn read_ops(app: &App) -> Vec<Value> {
    app.store.kv_get("pending_ops").map(|s| load_ops(&s)).unwrap_or_default()
}
fn write_ops(app: &App, ops: &[Value]) {
    app.store.kv_set("pending_ops", &Value::Array(ops.to_vec()).to_string());
    if ops.is_empty() {
        let _ = app.handle.emit("offline", json!({ "pending": false }));
    }
}

/// Gmail may take this change later: no network, a server error or a quota pause.
/// Any other refusal is Gmail's answer.
pub fn change_can_wait(e: &crate::gmail::ApiError) -> bool {
    e.status == 429 || !(400..500).contains(&e.status) || is_offline(&e.message)
}

fn op_thread(op: &Value) -> Option<&str> {
    op["path"].as_str()?.strip_prefix("/threads/")?.split('/').next()
}

/// Remember the changes of one conversation that Gmail did not take. A sort tags its change with the
/// run and op id, so undo can cancel that op and no other.
/// `first`: this change was on its way before the ones already waiting for the conversation.
pub fn queue_ops(app: &App, account: &str, thread: &str, steps: Vec<(String, Value)>, base: Option<&str>, sort: Option<(&str, &str)>, first: bool) {
    if steps.is_empty() { return; }
    let _g = OPS.lock().unwrap();
    let mut l = read_ops(app);
    let mut at = l.len();
    if first {
        at = l.iter().position(|op| op["account"] == account && op_thread(op) == Some(thread)).unwrap_or(at);
    }
    for (i, (path, body)) in steps.into_iter().enumerate() {
        let mut op = json!({ "id": sort.map_or_else(new_op_id, |s| s.1.to_string()), "account": account, "path": path, "body": body });
        if let Some(base) = base {
            op["history"] = json!(base);
        }
        if let Some((run, _)) = sort {
            op["sortRun"] = json!(run);
        }
        l.insert(at + i, op);
    }
    write_ops(app, &l);
    let _ = app.handle.emit("offline", json!({ "pending": true }));
}

/// An old queue file is a JSON list. Ops written before ids existed still load.
pub fn load_ops(raw: &str) -> Vec<Value> {
    serde_json::from_str(raw).unwrap_or_default()
}

/// Give any op that has no id one, so a later success can remove that op and no other.
pub fn ensure_op_ids(ops: &mut [Value]) -> bool {
    let mut changed = false;
    for op in ops.iter_mut() {
        if op["id"].as_str().unwrap_or("").is_empty() {
            op["id"] = json!(new_op_id());
            changed = true;
        }
    }
    changed
}

/// Disk queue after some posts succeeded. Anything not in `sent_ids` stays, including an op
/// whose post was in flight when the process died.
pub fn ops_kept_until_success(ops: &[Value], sent_ids: &[String]) -> Vec<Value> {
    ops.iter().filter(|op| {
        let id = op["id"].as_str().unwrap_or("");
        id.is_empty() || !sent_ids.iter().any(|s| s == id)
    }).cloned().collect()
}

/// Drop one sort op by its id and run tag. Snooze, mute and done ops have no tag, so they stay.
pub fn ops_without_sort(ops: &[Value], op_id: &str, sort_run: &str) -> Vec<Value> {
    ops.iter().filter(|op| !(op["id"].as_str() == Some(op_id) && op["sortRun"].as_str() == Some(sort_run))).cloned().collect()
}

/// Undo's queue edit. An in-flight or requeued original stays until its post finishes;
/// the reverse is always appended, so it cannot pass that original.
pub fn plan_undo_queue(ops: &[Value], op_id: &str, sort_run: &str, in_flight: bool, reverse: Value) -> Vec<Value> {
    let mut out = if in_flight || op_id.is_empty() { ops.to_vec() } else { ops_without_sort(ops, op_id, sort_run) };
    out.push(reverse);
    out
}

pub fn op_in_flight(id: &str) -> bool {
    !id.is_empty() && in_flight_set().lock().unwrap().contains(id)
}

/// Cancel one tagged sort op if it is still queued and not being sent. Returns false otherwise.
pub fn remove_sort_op(app: &App, op_id: &str, sort_run: &str) -> bool {
    if op_id.is_empty() || sort_run.is_empty() {
        return false;
    }
    let _g = OPS.lock().unwrap();
    if op_in_flight(op_id) {
        return false;
    }
    let now = read_ops(app);
    let keep = ops_without_sort(&now, op_id, sort_run);
    let removed = keep.len() != now.len();
    if removed {
        write_ops(app, &keep);
    }
    removed
}

/// Put the reverse on the ordered queue, after the original if that op is still in flight.
/// The cache updates now. Gmail is told later, in queue order, so the reverse cannot pass the original.
pub fn enqueue_undo(app: &App, account: &str, id: &str, add: &[String], remove: &[String], op_id: &str, sort_run: &str) {
    let mut labels = app.store.get(account, id).map(|r| r.labels).unwrap_or_default();
    labels.retain(|l| !remove.iter().any(|r| r == l));
    for a in add {
        if !labels.iter().any(|l| l == a) {
            labels.push(a.clone());
        }
    }
    app.store.set_labels(account, id, &labels);
    let reverse = json!({
        "id": new_op_id(), "account": account, "path": format!("/threads/{id}/modify"),
        "body": { "addLabelIds": add, "removeLabelIds": remove },
    });
    let _g = OPS.lock().unwrap();
    let now = read_ops(app);
    let next = plan_undo_queue(&now, op_id, sort_run, op_in_flight(op_id), reverse);
    write_ops(app, &next);
    let _ = app.handle.emit("offline", json!({ "pending": true }));
}

/// The labels that Gmail adds and removes for this request.
fn sent_labels<'a>(path: &str, body: &'a Value) -> (Vec<&'a str>, Vec<&'a str>) {
    let ids = |field: &str| body[field].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    // Gmail ignores the body of /untrash: its new labels follow in their own request.
    (if path.ends_with("/untrash") { vec![] } else { ids("addLabelIds") }, ids("removeLabelIds"))
}

/// Every change to a conversation's labels goes to Gmail here.
pub async fn post_labels(app: &App, account: &str, path: &str, body: &Value) -> Result<Value, crate::gmail::ApiError> {
    let id = path.split('/').nth(2).unwrap_or("");
    let (add, remove) = sent_labels(path, body);
    let mark = app.store.own_labels_start(account, id, &add, &remove);
    let result = app.gmail.post(account, path, body).await;
    app.store.own_labels_end(account, id, mark, match &result {
        Ok(_) => Some(true),
        Err(e) if e.message == crate::gmail::NO_CONNECTION || (e.status != 429 && (400..500).contains(&e.status)) => Some(false),
        Err(_) => None,
    });
    result
}

/// History ID, thread, label, and whether the label was added (None: it came with a
/// new message, so it was not our change).
pub fn label_events(page: &Value) -> Res<Vec<(u64, &str, &str, Option<bool>)>> {
    let mut out = vec![];
    for h in page["history"].as_array().into_iter().flatten() {
        let version = h["id"].as_str().and_then(|v| v.parse().ok()).ok_or("Missing Gmail history ID.")?;
        for (event, added) in [("labelsAdded", Some(true)), ("labelsRemoved", Some(false)), ("messagesAdded", None)] {
            for change in h[event].as_array().into_iter().flatten() {
                let Some(thread) = change["message"]["threadId"].as_str() else { continue };
                let labels = change["labelIds"].as_array().or_else(|| change["message"]["labelIds"].as_array());
                // Gmail does not promise labels on a new message. Then take it as unread.
                if added.is_none() && labels.is_none() { out.push((version, thread, "UNREAD", None)); }
                out.extend(labels.into_iter().flatten().filter_map(Value::as_str).map(|label| (version, thread, label, added)));
            }
        }
    }
    Ok(out)
}

// Thread -> label -> its changes. Take one snapshot per account before
// replay: one of our own POSTs can produce several separate history events.
type LabelHistory = HashMap<String, HashMap<String, Vec<(u64, Option<bool>)>>>;

async fn changed_labels(app: &App, account: &str, base: u64) -> Res<Option<LabelHistory>> {
    let mut changed = LabelHistory::new();
    let mut path = format!("/history?startHistoryId={base}&maxResults=500");
    let len = path.len();
    loop {
        let page = match app.gmail.get_bg(account, &path).await {
            Ok(page) => page,
            Err(e) if e.status == 404 => return Ok(None),
            Err(e) => return Err(e.message),
        };
        for (version, thread, label, added) in label_events(&page)? {
            changed.entry(thread.into()).or_default().entry(label.into()).or_default().push((version, added));
        }
        let Some(token) = page["nextPageToken"].as_str() else { break };
        path.truncate(len);
        path.push_str("&pageToken=");
        path.push_str(&urlencoding::encode(token));
    }
    Ok(Some(changed))
}

// Only a change on another device AFTER ours may win: the user's own last wish is
// never dropped. Our changes since `base` (sent before this one was queued, by an
// interrupted replay, or with a lost answer) are in the history too, so count from
// the last of those. A newer Inbox change must not discard an unrelated star.
async fn replay_labels(app: &App, op: &mut Value, snapshots: &mut HashMap<String, LabelHistory>) -> Res<bool> {
    let Some(base) = op["history"].as_str().and_then(|s| s.parse::<u64>().ok()) else { return Ok(true) };
    let account = op["account"].as_str().unwrap_or("");
    let Some((thread, action)) = op["path"].as_str().and_then(|p| p.strip_prefix("/threads/")).and_then(|p| p.split_once('/')) else { return Ok(true) };
    if !snapshots.contains_key(account) {
        // One snapshot serves every waiting change of the account: start at the oldest.
        let from = read_ops(app).iter().filter(|o| o["account"] == account)
            .filter_map(|o| o["history"].as_str()?.parse().ok()).fold(base, u64::min);
        let Some(changes) = changed_labels(app, account, from).await? else {
            let _ = app.handle.emit("notice", json!({ "message": "Gmail no longer has the history for an offline change. Check the conversation.", "account": account, "id": thread }));
            return Ok(false);
        };
        snapshots.insert(account.into(), changes);
    }
    let Some(labels) = snapshots[account].get(thread) else { return Ok(true) };
    let own = app.store.own_labels(account, Some(thread));
    let changed_elsewhere = |label: &str| {
        let Some(changes) = labels.get(label) else { return false };
        let since = own.iter().filter(|o| o.label == label).filter_map(|o| match o.history {
            Some(seen) if seen > 0 => Some(seen as u64),
            _ => changes.iter().filter(|(_, added)| *added == Some(o.added)).map(|(v, _)| *v).max(),
        }).fold(base, u64::max);
        changes.iter().any(|(v, _)| *v > since)
    };
    if action == "untrash" { return Ok(!changed_elsewhere("TRASH")); }
    if action == "trash" {
        // Trash takes the whole conversation, so it must not take mail nobody has seen.
        // A filter can keep that out of the inbox, but it is unread.
        let new_mail = ["INBOX", "UNREAD"].iter().any(|l| labels.get(*l).is_some_and(|c| c.iter().any(|(v, added)| *v > base && added.is_none())));
        if !new_mail && !changed_elsewhere("INBOX") && !changed_elsewhere("TRASH") { return Ok(true); }
        let there = labels.get("TRASH").and_then(|c| c.iter().max_by_key(|(v, _)| *v)).is_some_and(|(v, added)| *v > base && *added == Some(true));
        if new_mail || !there {
            let _ = app.handle.emit("notice", json!({ "message": "This conversation changed after you deleted it, so Mailview did not move it to Trash.", "account": account, "id": thread }));
        }
        return Ok(false);
    }
    let mut pending = false;
    for field in ["addLabelIds", "removeLabelIds"] {
        if let Some(ids) = op["body"][field].as_array_mut() {
            ids.retain(|id| !changed_elsewhere(id.as_str().unwrap_or("")));
            pending |= !ids.is_empty();
        }
    }
    Ok(pending)
}

// The snapshot is older than a change that Gmail just took, so for these labels it
// holds nothing that may win over the next queued change.
fn forget_sent(op: &Value, snapshots: &mut HashMap<String, LabelHistory>) {
    let path = op["path"].as_str().unwrap_or("");
    let Some(labels) = snapshots.get_mut(op["account"].as_str().unwrap_or(""))
        .and_then(|threads| threads.get_mut(path.split('/').nth(2).unwrap_or(""))) else { return };
    let (add, remove) = sent_labels(path, &op["body"]);
    for label in add.into_iter().chain(remove) {
        labels.remove(label);
    }
}

/// Send queued changes, in order for each account. One account's failure does not stop another's. An op stays on disk until Gmail accepts it (or refuses it).
/// In-flight is memory only: a crash mid-post leaves the op to be tried again.
pub async fn flush_ops(app: &App) {
    if FLUSHING.swap(true, Ordering::AcqRel) {
        return;
    }
    struct EndFlush;
    impl Drop for EndFlush {
        fn drop(&mut self) { FLUSHING.store(false, Ordering::Release); }
    }
    let _end = EndFlush;
    let mut snapshots = HashMap::new();
    let mut failed = HashSet::new();
    {
        let _g = OPS.lock().unwrap();
        let mut ops = read_ops(app);
        if ensure_op_ids(&mut ops) {
            write_ops(app, &ops);
        }
    }
    loop {
        // An unreadable list says nothing about an account: keep its changes.
        let Ok(accounts) = crate::get_accounts() else { return };
        let op = {
            let _g = OPS.lock().unwrap();
            let ops = read_ops(app);
            let next = ops.into_iter().find(|op| !failed.contains(op["account"].as_str().unwrap_or("")) && !op_in_flight(op["id"].as_str().unwrap_or("")));
            if let Some(op) = next {
                if let Some(id) = op["id"].as_str() {
                    in_flight_set().lock().unwrap().insert(id.to_string());
                }
                Some(op)
            } else {
                None
            }
        };
        let Some(mut op) = op else { return };
        let id = op["id"].as_str().unwrap_or("").to_string();
        let done = if !accounts.iter().any(|a| op["account"] == a.email) {
            true
        } else if let Ok(_turn) = crate::turn(op_thread(&op).unwrap_or("")).try_lock() {
            match replay_labels(app, &mut op, &mut snapshots).await {
                Err(_) => false,
                Ok(false) => true,
                Ok(true) => match post_labels(app, op["account"].as_str().unwrap_or(""), op["path"].as_str().unwrap_or(""), &op["body"]).await {
                    Ok(_) => {
                        forget_sent(&op, &mut snapshots);
                        true
                    }
                    Err(e) if e.status >= 400 && e.status < 500 && e.status != 429 && e.status != 401 => true,
                    Err(_) => false,
                },
            }
        } else {
            false // Its conversation has a change on its way; that one wakes us when it ends.
        };
        in_flight_set().lock().unwrap().remove(&id);
        if !done {
            failed.insert(op["account"].as_str().unwrap_or("").to_string());
            continue;
        }
        let _g = OPS.lock().unwrap();
        let now = read_ops(app);
        write_ops(app, &ops_kept_until_success(&now, std::slice::from_ref(&id)));
    }
}

pub fn has_pending_ops(app: &App, account: &str) -> bool {
    read_ops(app).iter().any(|op| op["account"] == account)
}

pub fn pending_ops(app: &App) -> usize {
    app.store.kv_get("pending_ops").and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok()).map(|l| l.len()).unwrap_or(0)
}

// ---------------- mute, block ----------------

pub async fn mute(app: &App, account: &str, id: &str, on: bool) -> Res<()> {
    crate::gmail::check_id(id)?;
    known(account)?;
    let lid = label_id(app, account, MUTE_LABEL, on).await?;
    match (on, lid) {
        (true, Some(l)) => modify_thread(app, account, id, vec![l], vec!["INBOX".into()], None, None).await.map(|_| ()),
        (false, Some(l)) => modify_thread(app, account, id, vec!["INBOX".into()], vec![l], None, None).await.map(|_| ()),
        _ => Ok(()),
    }
}

pub async fn block(app: &App, account: &str, id: &str, email: &str) -> Res<()> {
    crate::gmail::check_id(id)?;
    known(account)?;
    let e = email.trim().to_lowercase();
    if !e.contains('@') {
        return Err("No sender address to block.".into());
    }
    add_to_list("blocked", &e)?;
    modify_thread(app, account, id, vec![], vec![], Some(true), None).await.map(|_| ())
}

pub fn unblock(email: &str) -> Res<()> {
    let e = email.trim().to_lowercase();
    edit_list("blocked", |list| list.retain(|x| x != &e))
}

pub fn toggle_vip(email: &str) -> Res<bool> {
    let e = email.trim().to_lowercase();
    edit_list("vip", |list| {
        if list.contains(&e) {
            list.retain(|x| x != &e);
            false
        } else {
            list.push(e);
            true
        }
    })
}

// ---------------- waiting for a reply ----------------

pub fn waiting_days() -> i64 {
    config()["waitingDays"].as_i64().unwrap_or(3).max(0)
}

/// Threads where your message is the newest one, sent more than `days` ago (up to 60 days back).
pub fn waiting(app: &App, accts: &[String], days: i64) -> Vec<ThreadRow> {
    let now = now_ms();
    // Look back 21 days by default: older silence is rarely still a follow-up. Set "waitingMaxDays" to change it.
    let max = crate::config()["waitingMaxDays"].as_i64().filter(|d| *d > days).unwrap_or(21.max(days + 1));
    let (newest, oldest) = (now - days * 86_400_000, now - max * 86_400_000);
    app.store
        .list(LAST_SENT, accts, 1000)
        .into_iter()
        .filter(|r| r.date <= newest && r.date >= oldest && !r.labels.iter().any(|l| l == "TRASH" || l == "SPAM" || l == "DRAFT" && r.count == 1))
        .collect()
}

/// Older cached sent threads have no LAST_SENT marker yet: refresh them once.
pub async fn mark_sent_once(app: &App) {
    for a in accounts() {
        if app.store.sync_point(&a.email).is_none() {
            continue;
        }
        // v1: the LAST_SENT marker on sent threads. v2: the _ATT (has files) marker on inbox and starred threads.
        for (k, labels) in [(format!("lastsent_v1:{}", a.email), &["SENT"][..]), (format!("att_v1:{}", a.email), &["INBOX", "STARRED"][..])] {
            if app.store.kv_get(&k).is_some() {
                continue;
            }
            let mut ids: Vec<String> = vec![];
            for l in labels {
                for (id, _) in app.store.ids_with_label(&a.email, l) {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
            }
            crate::refresh_threads(app, &a.email, ids, true).await;
            app.store.kv_set(&k, "1");
            let _ = app.handle.emit("changed", &a.email);
        }
    }
}

// ---------------- labels ----------------

pub async fn list_labels(app: &App, account: &str) -> Res<Vec<Value>> {
    known(account)?;
    let j = app.gmail.get(account, "/labels").await?;
    let mut map = std::collections::HashMap::new();
    let mut out = vec![];
    for l in j["labels"].as_array().into_iter().flatten() {
        let (Some(id), Some(name)) = (l["id"].as_str(), l["name"].as_str()) else { continue };
        map.insert(name.to_string(), id.to_string());
        if l["type"].as_str() == Some("user") {
            out.push(json!({ "id": id, "name": name, "color": l["color"]["backgroundColor"] }));
        }
    }
    app.labels.lock().unwrap().insert(account.to_string(), map);
    out.sort_by(|a, b| a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase()));
    Ok(out)
}

// ---------------- person panel and optional people notes ----------------

fn vault_dir(cfg: &Value) -> Option<std::path::PathBuf> {
    let v = cfg["vaultPeople"].as_str().map(str::trim).filter(|s| !s.is_empty())?;
    Some(match v.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => std::path::PathBuf::from(v),
    })
}

struct VaultNote {
    path: std::path::PathBuf,
    title: String,
    text: String,
}
struct VaultCache {
    root: std::path::PathBuf,
    loaded: Instant,
    notes: Vec<VaultNote>,
}
static VAULT: Mutex<Option<VaultCache>> = Mutex::new(None);

fn vault_notes(root: std::path::PathBuf) -> std::sync::MutexGuard<'static, Option<VaultCache>> {
    let mut g = VAULT.lock().unwrap();
    let fresh = g.as_ref().is_some_and(|c| c.root == root && c.loaded.elapsed() < Duration::from_secs(300));
    if !fresh {
        let mut notes = vec![];
        let mut stack = vec![(root.clone(), 0)];
        while let Some((dir, depth)) = stack.pop() {
            #[cfg(feature = "testkit")]
            if crate::testkit::local_file(&dir).is_err() { continue; }
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let p = e.path();
                #[cfg(feature = "testkit")]
                if p.is_symlink() { continue; }
                if p.is_dir() && depth < 2 {
                    stack.push((p, depth + 1));
                } else if p.extension().map(|x| x == "md").unwrap_or(false) {
                    if let Ok(text) = std::fs::read_to_string(&p) {
                        let title = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                        notes.push(VaultNote { path: p, title, text: text.chars().take(20_000).collect() });
                    }
                }
            }
        }
        *g = Some(VaultCache { root, loaded: Instant::now(), notes });
    }
    g
}

fn front(text: &str, key: &str) -> String {
    let mut lines = text.lines();
    if lines.next().map(|l| l.trim()) != Some("---") {
        return String::new();
    }
    for l in lines {
        if l.trim() == "---" {
            break;
        }
        if let Some(v) = l.strip_prefix(&format!("{key}:")) {
            return v.trim().trim_matches('"').trim_matches('\'').replace("[[", "").replace("]]", "").to_string();
        }
    }
    String::new()
}

fn vault_page(cfg: &Value, email: &str, name: &str) -> Value {
    let Some(root) = vault_dir(cfg) else { return Value::Null };
    let g = vault_notes(root);
    let Some(VaultCache { notes, .. }) = g.as_ref() else { return Value::Null };
    let e = email.to_lowercase();
    let n = name.trim().to_lowercase();
    let hit = notes
        .iter()
        .find(|v| !e.is_empty() && v.text.to_lowercase().contains(&e))
        .or_else(|| notes.iter().find(|v| !n.is_empty() && n.contains(' ') && v.title.to_lowercase() == n));
    match hit {
        Some(v) => json!({
            "title": v.title,
            "summary": front(&v.text, "summary"),
            "company": front(&v.text, "company"),
            "role": front(&v.text, "role"),
            "url": format!("obsidian://open?path={}", urlencoding::encode(&v.path.display().to_string())),
        }),
        None => Value::Null,
    }
}

pub fn person(app: &App, email: &str, accts: &[String]) -> Value {
    let e = email.trim().to_lowercase();
    let (name, n) = app.store.contact(&e).unwrap_or_default();
    let threads = app.store.search(&format!("from:{e}"), accts, 200);
    let to_them = app.store.search(&format!("to:{e}"), accts, 200);
    let mut all: Vec<ThreadRow> = threads;
    for r in to_them {
        if !all.iter().any(|x| x.account == r.account && x.id == r.id) {
            all.push(r);
        }
    }
    all.sort_by(|a, b| b.date.cmp(&a.date));
    let cfg = config();
    json!({
        "email": e, "name": name, "seen": n, "count": all.len(),
        "recent": all.iter().take(8).map(|r| json!({ "account": r.account, "id": r.id, "subject": r.subject, "date": r.date })).collect::<Vec<_>>(),
        "vault": vault_page(&cfg, &e, &name),
        "vip": list_of(&cfg["vip"]).contains(&e),
        "blocked": list_of(&cfg["blocked"]).contains(&e),
    })
}

// ---------------- attachments on new mail ----------------

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub filename: String,
    #[serde(default)]
    pub mime_type: String,
    /// Standard base64 (from the composer), or
    #[serde(default)]
    pub data: Option<String>,
    /// a local file path (from a Claude draft).
    #[serde(default)]
    pub path: Option<String>,
}

pub fn mime_for(name: &str) -> String {
    let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "txt" | "md" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "zip" => "application/zip",
        "ics" => "text/calendar",
        _ => "application/octet-stream",
    }
    .into()
}

pub const MAX_ATTACH: usize = 24 * 1024 * 1024;

pub fn load_uploads(list: &[Upload]) -> Res<Vec<crate::mime::Attachment>> {
    use base64::Engine;
    let mut out = vec![];
    let mut total = 0usize;
    for u in list {
        let data = match (&u.data, &u.path) {
            (Some(d), _) => base64::engine::general_purpose::STANDARD.decode(d.as_bytes()).map_err(|e| format!("{}: {e}", u.filename))?,
            (None, Some(p)) => {
                #[cfg(feature = "testkit")]
                crate::testkit::local_file(p)?;
                std::fs::read(p).map_err(|e| format!("Cannot read {p}: {e}"))?
            }
            _ => return Err(format!("{}: the file is missing. Remove it and add it again.", u.filename)),
        };
        total += data.len();
        if total > MAX_ATTACH {
            return Err("Attachments are larger than Gmail allows (25 MB in all).".into());
        }
        let mime_type = if u.mime_type.is_empty() { mime_for(&u.filename) } else { u.mime_type.clone() };
        out.push(crate::mime::Attachment { filename: u.filename.clone(), mime_type, data, content_id: None });
    }
    Ok(out)
}

/// Never let a draft pick up keys or secrets. Same rule for a path sent to the host Mac.
pub fn refuse_attach_path(p: &str) -> Res<()> {
    let pb = std::path::PathBuf::from(p);
    let low = p.to_lowercase();
    if ["/.ssh/", "/.gnupg/", "/.config/", "/.credentials", "/.aws/", "/keychains/", ".env", "id_rsa", "id_ed25519"].iter().any(|x| low.contains(x)) || !pb.is_absolute() {
        return Err(format!("Mailview does not attach {p}"));
    }
    Ok(())
}

/// Read each agent file once. The source is display metadata, never a send-time upload path.
pub fn path_uploads(paths: &Value) -> Res<(Vec<crate::mime::Attachment>, Vec<String>)> {
    use std::io::Read;
    let mut files = vec![];
    let mut sources = vec![];
    if paths.is_null() { return Ok((files, sources)); }
    let paths = paths.as_array().ok_or("Give a list of absolute attachment paths.")?;
    let home = std::path::PathBuf::from(std::env::var_os("HOME").ok_or("HOME is not set.")?);
    let root = home.canonicalize().map_err(|e| e.to_string())?;
    let mut left = MAX_ATTACH;
    for item in paths {
        let p = item.as_str().ok_or("Give an absolute attachment path.")?;
        refuse_attach_path(p)?;
        #[cfg(feature = "testkit")]
        crate::testkit::local_file(p)?;
        let path = std::path::Path::new(p);
        let canonical = path.canonicalize().map_err(|e| format!("Cannot read {p}: {e}"))?;
        let source = canonical.to_str().ok_or("The attachment path is not valid text.")?;
        refuse_attach_path(source)?;
        if crate::attach::dest_allowed(&root, &canonical).is_err() || crate::attach::dest_allowed(&home, path).is_err()
            || canonical.starts_with(crate::data_dir()) || source.chars().any(crate::mcp::invisible) {
            return Err("Choose a visible file in your home folder, outside Library and Mailview data.".into());
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(&canonical).map_err(|e| format!("Cannot open {p}: {e}"))?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() { return Err(format!("{p} is not a regular file.")); }
        let too_big = "Attachments are larger than Gmail allows (25 MB in all).";
        if meta.len() > left as u64 { return Err(too_big.into()); }
        let mut data = Vec::with_capacity(meta.len() as usize);
        file.take(left as u64 + 1).read_to_end(&mut data).map_err(|e| e.to_string())?;
        if data.len() > left { return Err(too_big.into()); }
        left -= data.len();
        let filename = canonical.file_name().unwrap().to_string_lossy().into_owned();
        files.push(crate::mime::Attachment { mime_type: mime_for(&filename), filename, data, content_id: None });
        sources.push(source.to_owned());
    }
    Ok((files, sources))
}

fn read_attach_bytes(path: &str) -> Res<Vec<u8>> {
    #[cfg(feature = "testkit")]
    crate::testkit::local_file(path)?;
    let pb = std::path::Path::new(path);
    let meta = std::fs::metadata(pb).map_err(|e| format!("Cannot read {path}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("{path} is not a file"));
    }
    if meta.len() > MAX_ATTACH as u64 {
        return Err("This file is larger than Gmail allows (25 MB).".into());
    }
    std::fs::read(pb).map_err(|e| format!("Cannot read {path}: {e}"))
}

/// Turn each upload that names a local path into base64 `data` and clear the path.
/// The host Mac refuses a path (it would read its own disk). A file that cannot be read is an error:
/// it is not dropped.
pub fn embed_upload_paths(uploads: &mut [Upload]) -> Res<()> {
    embed_upload_paths_with(uploads, read_attach_bytes)
}

pub fn embed_upload_paths_with(uploads: &mut [Upload], mut read: impl FnMut(&str) -> Res<Vec<u8>>) -> Res<()> {
    use base64::Engine;
    let mut total = 0usize;
    for u in uploads.iter() {
        if u.path.is_some() {
            continue;
        }
        if let Some(d) = &u.data {
            total = total.saturating_add(d.len().saturating_mul(3) / 4);
        }
    }
    if total > MAX_ATTACH {
        return Err("Attachments are larger than Gmail allows (25 MB in all).".into());
    }
    for u in uploads.iter_mut() {
        let Some(path) = u.path.clone() else { continue };
        refuse_attach_path(&path)?;
        let data = read(&path)?;
        if data.len() > MAX_ATTACH || total.saturating_add(data.len()) > MAX_ATTACH {
            return Err(if data.len() > MAX_ATTACH {
                "This file is larger than Gmail allows (25 MB).".into()
            } else {
                "Attachments are larger than Gmail allows (25 MB in all).".into()
            });
        }
        total += data.len();
        u.data = Some(base64::engine::general_purpose::STANDARD.encode(&data));
        u.path = None;
    }
    Ok(())
}

/// Read a dropped or picked file from disk (Tauri gives paths for drops).
pub fn read_file(path: &str) -> Res<Value> {
    use base64::Engine;
    #[cfg(feature = "testkit")]
    crate::testkit::local_file(path)?;
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    if data.len() > MAX_ATTACH {
        return Err("This file is larger than Gmail allows (25 MB).".into());
    }
    let filename = std::path::Path::new(path).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "attachment".into());
    Ok(json!({ "filename": filename, "mimeType": mime_for(&filename), "size": data.len(), "data": base64::engine::general_purpose::STANDARD.encode(&data) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[test]
    fn concurrent_settings_edits_preserve_both_keys() {
        let path = std::env::temp_dir().join(format!("mv-settings-{}.json", rand::random::<u128>()));
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for key in ["theme", "clientId"] {
                let (path, start) = (&path, &start);
                scope.spawn(move || {
                    start.wait();
                    update_config_at(path, |map| {
                        map.insert(key.into(), json!(key));
                        Ok(())
                    }).unwrap();
                });
            }
        });
        let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved, json!({"theme":"theme","clientId":"clientId"}));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn settings_pages_patch_only_edited_fields_in_the_latest_config() {
        let path = std::env::temp_dir().join(format!("mv-settings-{}.json", rand::random::<u128>()));
        let save = |patch: Value| update_config_at(&path, |map| patch_settings(map, &patch)).unwrap();
        save(json!({
            "sort":{"accounts":{"work@example.com":{"model":true,"rules":true}}, "rules":[]},
            "replySignatures":{"work@example.com":"Old", "other@example.org":"Remove"},
            "attachmentCache":{"keepDaysByAccount":{"other@example.org":30}, "maxGB":3}
        }));
        // Both pages opened the same snapshot, then sent only their own changes.
        save(json!({
            "sort":{"accounts":{"work@example.com":{"rules":false}}, "rules":[{"name":"Bills"}]},
            "replySignatures":{"work@example.com":"New"},
            "attachmentCache":{"keepDaysByAccount":{"work@example.com":180}}
        }));
        save(json!({
            "sort":{"accounts":{"work@example.com":{"model":false}}},
            "replySignatures":{"other@example.org":null},
            "attachmentCache":{"keepDaysByAccount":{"other@example.org":null}, "maxGB":6},
            "clientId":"ignored"
        }));
        let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(saved, json!({
            "sort":{"accounts":{"work@example.com":{"model":false,"rules":false}}, "rules":[{"name":"Bills"}]},
            "replySignatures":{"work@example.com":"New"},
            "attachmentCache":{"keepDaysByAccount":{"work@example.com":180}, "maxGB":6}
        }));
    }

    #[test]
    fn account_list_distinguishes_missing_broken_and_unreadable() {
        let dir = std::env::temp_dir().join(format!("mv-accounts-{}", rand::random::<u128>()));
        let path = dir.join("accounts.json");
        let read = || read_list::<crate::Account>(&path);
        assert!(read().unwrap().is_empty());
        std::fs::create_dir_all(&path).unwrap();
        assert!(read().is_err());
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "[{").unwrap();
        assert!(read().is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "[{");
        save_json(&path, &json!([{"email":"test@example.org","color":"red"}])).unwrap();
        assert_eq!(read().unwrap()[0].email, "test@example.org");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn broken_settings_are_not_replaced() {
        let path = std::env::temp_dir().join(format!("mv-settings-{}.json", rand::random::<u128>()));
        for broken in ["{\"theme\":", "[]", "null"] {
            std::fs::write(&path, broken).unwrap();
            let err = update_config_at(&path, |map| {
                map.insert("theme".into(), json!("day"));
                Ok(())
            }).unwrap_err();
            assert!(err.contains("config.json"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), broken);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn people_notes_require_an_explicit_folder() {
        for cfg in [json!({}), json!({"vaultPeople": null}), json!({"vaultPeople": "  "})] {
            assert_eq!(vault_dir(&cfg), None);
            assert_eq!(vault_page(&cfg, "alex@example.com", "Alex Lee"), Value::Null);
        }
        let cfg = json!({"vaultPeople": "~/Notes/People"});
        assert_eq!(vault_dir(&cfg), Some(home().join("Notes/People")));
    }

    #[test]
    fn default_thread_notices_are_unchanged() {
        use Arrival::*;
        let d = ThreadNotify::Default;
        // (mode, hidden account, vip) -> as before this setting existed.
        assert_eq!(arrival_action(false, false, "vip", false, true, d), Notify);
        assert_eq!(arrival_action(false, false, "vip", false, false, d), Quiet);
        assert_eq!(arrival_action(false, false, "", false, false, d), Quiet, "no mode is vip");
        assert_eq!(arrival_action(false, false, "all", false, false, d), Notify);
        assert_eq!(arrival_action(false, false, "all", true, false, d), Quiet, "hidden account: VIPs only");
        assert_eq!(arrival_action(false, false, "all", true, true, d), Notify);
        assert_eq!(arrival_action(false, false, "off", false, true, d), Quiet);
    }

    #[test]
    fn watch_beats_the_vip_filter() {
        use Arrival::*;
        let w = ThreadNotify::Watch;
        assert_eq!(arrival_action(false, false, "vip", false, false, w), Notify);
        assert_eq!(arrival_action(false, false, "all", true, false, w), Notify, "also in a hidden account");
        assert_eq!(arrival_action(false, false, "vip", false, true, w), Notify);
        // Off is off: the setting turns every notice off, watched threads too.
        assert_eq!(arrival_action(false, false, "off", false, false, w), Quiet);
    }

    #[test]
    fn silence_beats_a_vip_and_all() {
        use Arrival::*;
        let s = ThreadNotify::Silence;
        assert_eq!(arrival_action(false, false, "vip", false, true, s), Quiet);
        assert_eq!(arrival_action(false, false, "all", false, true, s), Quiet);
        assert_eq!(arrival_action(false, false, "all", false, false, s), Quiet);
    }

    #[test]
    fn block_and_mute_still_win() {
        use Arrival::*;
        for t in [ThreadNotify::Default, ThreadNotify::Watch, ThreadNotify::Silence] {
            for mode in ["vip", "all", "off"] {
                assert_eq!(arrival_action(true, false, mode, false, true, t), Trash, "{t:?} {mode}");
                assert_eq!(arrival_action(true, true, mode, false, true, t), Trash, "block before mute");
                assert_eq!(arrival_action(false, true, mode, false, true, t), Archive, "{t:?} {mode}");
            }
        }
    }

    #[test]
    fn thread_notify_words() {
        assert_eq!(ThreadNotify::parse("watch"), Some(ThreadNotify::Watch));
        assert_eq!(ThreadNotify::parse(" Silence "), Some(ThreadNotify::Silence));
        assert_eq!(ThreadNotify::parse("default"), Some(ThreadNotify::Default));
        assert_eq!(ThreadNotify::parse("mute"), None, "mute is the Gmail-style archive, not this");
        assert_eq!(ThreadNotify::stored(Some("bogus".into())), ThreadNotify::Default);
        assert_eq!(ThreadNotify::stored(None), ThreadNotify::Default);
        for t in [ThreadNotify::Default, ThreadNotify::Watch, ThreadNotify::Silence] {
            assert_eq!(ThreadNotify::parse(t.as_str()), Some(t));
        }
    }

    fn up(path: Option<&str>, data: Option<&str>) -> Upload {
        Upload { filename: "note.txt".into(), mime_type: "text/plain".into(), data: data.map(str::to_string), path: path.map(str::to_string) }
    }

    #[test]
    fn path_becomes_data_and_secrets_are_refused() {
        let mut reads = 0;
        let mut ok = vec![up(Some("/tmp/mailview-note.txt"), None), up(None, Some("QWE="))];
        embed_upload_paths_with(&mut ok, |p| {
            reads += 1;
            assert_eq!(p, "/tmp/mailview-note.txt");
            Ok(b"hello".to_vec())
        })
        .unwrap();
        assert_eq!(reads, 1);
        assert!(ok[0].path.is_none());
        assert_eq!(ok[0].data.as_deref(), Some(base64::engine::general_purpose::STANDARD.encode(b"hello").as_str()));
        assert_eq!(ok[1].data.as_deref(), Some("QWE="));

        let mut secret = vec![up(Some("/Users/x/.ssh/id_ed25519"), Some("keep"))];
        let err = embed_upload_paths_with(&mut secret, |_| panic!("refused path must not be read")).unwrap_err();
        assert!(err.contains("does not attach"), "{err}");
        assert_eq!(secret[0].path.as_deref(), Some("/Users/x/.ssh/id_ed25519"));
        assert_eq!(secret[0].data.as_deref(), Some("keep"), "a refused file is not dropped");

        let mut missing = vec![up(Some("/tmp/mailview-missing.txt"), None)];
        let err = embed_upload_paths_with(&mut missing, |_| Err("Cannot read /tmp/mailview-missing.txt: not found".into())).unwrap_err();
        assert!(err.contains("Cannot read"), "{err}");
        assert!(missing[0].path.is_some(), "an unreadable file is not dropped");
        assert!(missing[0].data.is_none());

        let mut big = vec![up(Some("/tmp/mailview-big.bin"), None)];
        let err = embed_upload_paths_with(&mut big, |_| Ok(vec![0; MAX_ATTACH + 1])).unwrap_err();
        assert!(err.contains("25 MB"), "{err}");
        assert!(big[0].path.is_some());
    }

    #[test]
    fn launch_agent_is_the_binary_and_restarts_only_a_crash() {
        let body = launch_agent_body("/Users/x/Applications/Mailview.app/Contents/MacOS/mailview");
        assert!(body.contains("<string>/Users/x/Applications/Mailview.app/Contents/MacOS/mailview</string>"));
        assert!(body.contains("<string>--background</string>"));
        assert!(body.contains("<key>KeepAlive</key>"));
        assert!(body.contains("<key>SuccessfulExit</key>"));
        assert!(body.contains("<false/>"));
        assert!(!body.contains("/usr/bin/open"));
        assert!(!plist_needs_rewrite(&body));
        let old = "<key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-g</string><string>-b</string></array>";
        assert!(plist_needs_rewrite(old));
        assert!(plist_needs_rewrite("<key>KeepAlive</key><true/>"));
    }
}
