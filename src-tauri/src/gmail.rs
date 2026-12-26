//! Gmail API access: OAuth client, refresh tokens in the macOS keychain,
//! a per-account request limit, and backoff on quota errors.

use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Semaphore, SemaphorePermit};

pub const KC_SERVICE: &str = "mailview";
pub const RATE_LIMIT: &str = "Gmail asked us to wait. Mailview will check Sent and try again in one minute.";
const GMAIL: &str = "https://gmail.googleapis.com/gmail/v1/users/me";
/// Safe default: the shared gog project hit its cap near 2,000 units/min during tests.
const DEFAULT_QUOTA: u32 = 2000;
pub const SCOPE: &str = "https://www.googleapis.com/auth/gmail.modify";
/// Read and write events in the calendars of the account (RSVP, new events, agenda).
pub const CAL_SCOPE: &str = "https://www.googleapis.com/auth/calendar.events";

pub type Res<T> = Result<T, String>;

// IDs occupy one path segment. Attachment IDs are longer than message and thread IDs.
pub fn attachment_id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 2048 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn check_id(id: &str) -> Res<()> {
    if id.len() <= 64 && attachment_id_ok(id) { Ok(()) } else { Err("Invalid Gmail id.".into()) }
}

// Also check paths from the offline queue and IDs supplied by Gmail itself, before URL normalization.
fn check_path(path: &str) -> Res<()> {
    let path = path.split_once('?').map_or(path, |(p, _)| p);
    let Some((resource, rest)) = path.strip_prefix('/').and_then(|p| p.split_once('/')) else { return Ok(()) };
    if !matches!(resource, "threads" | "messages" | "drafts") { return Ok(()); }
    let Some((id, suffix)) = rest.split_once('/') else { return check_id(rest) };
    check_id(id)?;
    match resource {
        "threads" if matches!(suffix, "modify" | "trash" | "untrash") => Ok(()),
        "messages" if suffix.strip_prefix("attachments/").is_some_and(attachment_id_ok) => Ok(()),
        _ => Err("Invalid Gmail path.".into()),
    }
}

// Secrets: macOS keychain through the `security` tool (no prompts for items
// it made), Linux Secret Service through the `keyring` crate.
#[cfg(feature = "testkit")]
pub use crate::testkit::{kc_del, kc_get, kc_set};
#[cfg(all(target_os = "macos", not(feature = "testkit")))]
pub fn kc_get(service: &str, account: &str) -> Option<String> {
    let out = Command::new("/usr/bin/security").args(["find-generic-password", "-s", service, "-a", account, "-w"]).output().ok()?;
    if !out.status.success() { return None; }
    Some(String::from_utf8_lossy(&out.stdout).trim_end_matches('\n').to_string())
}
#[cfg(any(all(target_os = "macos", not(feature = "testkit")), test))]
fn keychain_command(service: &str, account: &str, value: &str) -> Res<String> {
    use std::fmt::Write;
    // Both names go in double quotes, so a quote or a backslash could end them. An address may hold an apostrophe.
    let valid = |s: &str| !s.is_empty() && !s.starts_with('-') && s.bytes().all(|c| c.is_ascii_graphic() && !matches!(c, b'"' | b'\\'));
    // `security -i` reads lines of at most 4096 bytes and would store a longer value cut off.
    if !valid(service) || !valid(account) || value.is_empty() || service.len() + account.len() + value.len() * 2 > 3900 {
        return Err("Invalid keychain item.".into());
    }
    let mut line = format!("add-generic-password -U -s \"{service}\" -a \"{account}\" -X ");
    line.reserve(value.len() * 2 + 1);
    for byte in value.as_bytes() {
        write!(line, "{byte:02x}").unwrap();
    }
    line.push('\n');
    Ok(line)
}
#[cfg(all(target_os = "macos", not(feature = "testkit")))]
pub fn kc_set(service: &str, account: &str, value: &str) -> Res<()> {
    use std::io::Write;
    use std::process::Stdio;
    let line = keychain_command(service, account, value)?;
    let mut child = Command::new("/usr/bin/security").arg("-i")
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map_err(|e| e.to_string())?;
    let sent = child.stdin.take().unwrap().write_all(line.as_bytes());
    let status = child.wait().map_err(|e| e.to_string())?;
    // Interactive security may exit successfully even when an individual command failed.
    if sent.is_err() || !status.success() || kc_get(service, account).as_deref() != Some(value) {
        return Err("Could not write to the keychain.".into());
    }
    Ok(())
}
#[cfg(all(target_os = "macos", not(feature = "testkit")))]
pub fn kc_del(service: &str, account: &str) {
    let _ = Command::new("/usr/bin/security").args(["delete-generic-password", "-s", service, "-a", account]).output();
}
#[cfg(all(not(target_os = "macos"), not(feature = "testkit")))]
pub fn kc_get(service: &str, account: &str) -> Option<String> {
    keyring::Entry::new(service, account).ok()?.get_password().ok()
}
#[cfg(all(not(target_os = "macos"), not(feature = "testkit")))]
pub fn kc_set(service: &str, account: &str, value: &str) -> Res<()> {
    keyring::Entry::new(service, account).and_then(|e| e.set_password(value)).map_err(|e| e.to_string())
}
#[cfg(all(not(target_os = "macos"), not(feature = "testkit")))]
pub fn kc_del(service: &str, account: &str) {
    if let Ok(e) = keyring::Entry::new(service, account) { let _ = e.delete_credential(); }
}

/// Open a URL in the default browser.
pub fn open_url(url: &str) {
    #[cfg(target_os = "macos")]
    spawn_reaped(Command::new("open").arg(url));
    #[cfg(not(target_os = "macos"))]
    spawn_reaped(Command::new("xdg-open").arg(url));
}

/// Start a helper process and collect it when it ends, so no zombie process stays behind.
pub fn spawn_reaped(cmd: &mut Command) {
    if cfg!(feature = "testkit") { return; }
    if let Ok(mut child) = cmd.spawn() {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

/// gog keeps its config in ~/Library/Application Support on macOS, ~/.config on Linux.
fn gog_dir() -> std::path::PathBuf {
    crate::home().join(if cfg!(target_os = "macos") { "Library/Application Support/gogcli" } else { ".config/gogcli" })
}

pub fn b64url_decode(s: &str) -> Vec<u8> {
    let clean: String = s.trim_end_matches('=').replace('+', "-").replace('/', "_");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(clean.as_bytes()).unwrap_or_default()
}
pub fn b64url(b: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

pub struct OAuthClient {
    pub id: String,
    secret: String,
    pub source: &'static str,
}

fn validate_client(id: &str, secret: &str) -> Res<()> {
    let suffix = ".apps.googleusercontent.com";
    if id.len() <= suffix.len() || !id.ends_with(suffix)
        || !id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-')) {
        return Err("Client ID: copy the full ID ending in .apps.googleusercontent.com.".into());
    }
    if secret.is_empty() || secret.len() > 200 || !secret.bytes().all(|c| (b' '..=b'~').contains(&c)) {
        return Err("Client secret: copy the secret from Google, without line breaks (up to 200 characters).".into());
    }
    Ok(())
}

// Unlike the normal defaults for missing preferences, a read failure here must never
// let setup overwrite a damaged file or detach accounts from their refresh tokens.
fn read_setup_file<T: serde::de::DeserializeOwned + Default>(name: &str) -> Res<T> {
    match std::fs::read(crate::conf_dir().join(name)) {
        Ok(data) => serde_json::from_slice(&data).map_err(|_| format!("Check the format of {name} before continuing.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(_) => Err(format!("Mailview cannot read {name}. Check its permissions and try again.")),
    }
}

pub fn save_client(id: String, secret: String, running: bool) -> Res<OAuthClient> {
    validate_client(&id, &secret)?;
    let env_id = std::env::var("MAILVIEW_CLIENT_ID").ok();
    if env_id.as_ref().is_some_and(|v| v != &id) {
        return Err("Client ID: MAILVIEW_CLIENT_ID overrides this setting. Use that ID or unset the variable and restart Mailview.".into());
    }
    let settings = read_setup_file::<serde_json::Map<String, Value>>("config.json")?;
    let old = settings.get("clientId");
    let current = env_id.as_deref().or_else(|| old.and_then(Value::as_str));
    let client = OAuthClient { id, secret, source: if env_id.is_some() { "env" } else { "own" } };
    if let Some(account) = read_setup_file::<Vec<crate::Account>>("accounts.json")?.first() {
        match current {
            None | Some("") => verify_existing_client(&client, &account.email)?,
            Some(id) if id == client.id && !running => {}
            _ => return Err("Client ID: existing accounts depend on the original Google client. Restore it or remove those accounts before changing clients.".into()),
        }
    }
    crate::extras::update_config(|map| {
        if map.get("clientId") != old {
            return Err("The Google client changed during setup. Try again.".into());
        }
        map.insert("clientId".into(), json!(client.id));
        Ok(())
    })?;
    if kc_set(KC_SERVICE, "client-secret", &client.secret).is_err() {
        crate::extras::update_config(|map| {
            restore_client_id(map, &client.id, old);
            Ok(())
        }).map_err(|_| "Could not restore config.json after a keychain error. Check your client ID before restarting.")?;
        return Err("Client secret: unlock the system keychain and try again.".into());
    }
    Ok(client)
}

fn restore_client_id(map: &mut serde_json::Map<String, Value>, id: &str, old: Option<&Value>) {
    if map.get("clientId").and_then(Value::as_str) == Some(id) {
        if let Some(previous) = old {
            map.insert("clientId".into(), previous.clone());
        } else {
            map.remove("clientId");
        }
    }
}

// Setup runs in spawn_blocking. Prove ownership before changing either stored credential.
fn verify_existing_client(client: &OAuthClient, email: &str) -> Res<()> {
    let refresh = kc_get(KC_SERVICE, &format!("refresh:{email}"))
        .ok_or("Cannot verify the original Google client. Unlock the keychain and try again.")?;
    let verified = tauri::async_runtime::block_on(async {
        let http = crate::http(reqwest::Client::builder().timeout(Duration::from_secs(30)).redirect(reqwest::redirect::Policy::none()))
            .map_err(|e| e.to_string())?;
        client.exchange(&http, &[("grant_type", "refresh_token"), ("refresh_token", &refresh)]).await
    });
    if !verified.is_ok_and(|reply| reply["access_token"].as_str().is_some_and(|s| !s.is_empty())) {
        return Err("Cannot verify this Google client with an existing sign-in. Check your connection and the original client ID and secret.".into());
    }
    Ok(())
}

impl OAuthClient {
    async fn exchange(&self, http: &crate::Http, params: &[(&str, &str)]) -> Res<Value> {
        let mut form: Vec<(&str, &str)> = vec![("client_id", &self.id), ("client_secret", &self.secret)];
        form.extend_from_slice(params);
        let r = http.post("https://oauth2.googleapis.com/token").form(&form).send().await.map_err(|e| format!("Network: {e}"))?;
        let ok = r.status().is_success();
        let j: Value = r.json().await.map_err(|e| e.to_string())?;
        if !ok {
            return Err(format!("Sign-in error: {} {}", j["error"].as_str().unwrap_or(""), j["error_description"].as_str().unwrap_or("")));
        }
        Ok(j)
    }
}

/// The gog "external" Desktop client, unless MAILVIEW_CLIENT_ID is set.
pub fn load_client() -> Res<OAuthClient> {
    // Own client: MAILVIEW_CLIENT_ID or "clientId" in ~/.config/mailview/config.json, secret in the keychain (mailview / client-secret).
    let env_id = std::env::var("MAILVIEW_CLIENT_ID").ok();
    let source = if env_id.is_some() { "env" } else { "own" };
    if let Some(id) = env_id.or_else(|| crate::config()["clientId"].as_str().map(String::from)) {
        let secret = kc_get(KC_SERVICE, "client-secret").ok_or("Keychain item mailview/client-secret is missing")?;
        validate_client(&id, &secret)?;
        return Ok(OAuthClient { id, secret, source });
    }
    let path = gog_dir().join("credentials-external.json");
    let txt = std::fs::read_to_string(&path).map_err(|_| format!("Cannot read {}", path.display()))?;
    let v: Value = serde_json::from_str(&txt).map_err(|e| e.to_string())?;
    let id = v["client_id"].as_str().ok_or("No client_id in gog credentials")?.to_string();
    let mut secret = kc_get("gogcli", "client/external/client-secret").ok_or("Cannot read the gog client secret from the keychain")?;
    if let Some(rest) = secret.strip_prefix("go-keyring-base64:") {
        secret = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(rest).unwrap_or_default()).unwrap_or_default();
    }
    validate_client(&id, &secret)?;
    Ok(OAuthClient { id, secret, source: "gog" })
}

struct Limits {
    total: Semaphore,
    background: Semaphore,
}

impl Limits {
    fn new() -> Self {
        Self { total: Semaphore::new(6), background: Semaphore::new(3) }
    }

    async fn acquire(&self, bg: bool) -> (SemaphorePermit<'_>, Option<SemaphorePermit<'_>>) {
        // Queue at the smaller gate first. Waiting prefetches never take a user slot.
        let background = if bg { Some(self.background.acquire().await.unwrap()) } else { None };
        (self.total.acquire().await.unwrap(), background)
    }
}

pub struct Gmail {
    pub http: crate::Http,
    client: Mutex<Arc<OAuthClient>>,
    tokens: Mutex<HashMap<String, (String, Instant)>>,
    limits: Mutex<HashMap<String, Arc<Limits>>>,
    cooldown: Mutex<HashMap<String, Instant>>,
    sent_headers: Mutex<HashMap<String, HashMap<String, String>>>,
    spent: Mutex<HashMap<String, VecDeque<(Instant, u32)>>>,
    per_min: u32,
    /// account -> the scopes Google granted, from the last token answer.
    scopes: Mutex<HashMap<String, String>>,
}

/// Gmail never got the request. Any other network error leaves that open.
pub const NO_CONNECTION: &str = "Network: no connection to Gmail.";

pub struct ApiError {
    pub status: u16,
    pub message: String,
}
/// Gmail said wait, or this app is waiting because Gmail did. Nothing was changed or sent.
pub fn is_quota(message: &str) -> bool {
    message.contains("Gmail asked us to slow down") || message.contains("waiting for Gmail quota")
}
impl From<ApiError> for String {
    fn from(e: ApiError) -> String { e.message }
}

impl Gmail {
    pub fn new(client: OAuthClient) -> Res<Self> {
        Ok(Self {
            http: crate::http(reqwest::Client::builder()
                .pool_max_idle_per_host(8)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30)))
                .map_err(|e| e.to_string())?,
            client: Mutex::new(Arc::new(client)),
            tokens: Mutex::new(HashMap::new()),
            limits: Mutex::new(HashMap::new()),
            cooldown: Mutex::new(HashMap::new()),
            sent_headers: Mutex::new(HashMap::new()),
            spent: Mutex::new(HashMap::new()),
            per_min: quota_per_min(),
            scopes: Mutex::new(HashMap::new()),
        })
    }

    pub fn client(&self) -> Arc<OAuthClient> {
        self.client.lock().unwrap().clone()
    }

    pub fn replace_client(&self, client: OAuthClient) {
        *self.client.lock().unwrap() = Arc::new(client);
    }

    pub async fn token_request(&self, params: &[(&str, &str)]) -> Res<Value> {
        self.client().exchange(&self.http, params).await
    }

    pub fn set_token(&self, email: &str, token: String, secs: u64) {
        self.tokens.lock().unwrap().insert(email.into(), (token, Instant::now() + Duration::from_secs(secs)));
    }
    pub fn forget(&self, email: &str) {
        self.tokens.lock().unwrap().remove(email);
    }
    pub fn set_scopes(&self, email: &str, scope: &str) {
        if !scope.is_empty() {
            self.scopes.lock().unwrap().insert(email.into(), scope.into());
        }
    }
    /// The scopes granted to this account, or None before the first token answer.
    pub fn scopes(&self, email: &str) -> Option<String> {
        self.scopes.lock().unwrap().get(email).cloned()
    }

    pub async fn token(&self, email: &str) -> Res<String> {
        if let Some((t, exp)) = self.tokens.lock().unwrap().get(email) {
            if *exp > Instant::now() + Duration::from_secs(60) {
                return Ok(t.clone());
            }
        }
        let refresh = crate::standby::token(&format!("refresh:{email}")).ok_or(format!("No sign-in for {email}. Add the account again."))?;
        let j = self.token_request(&[("grant_type", "refresh_token"), ("refresh_token", &refresh)]).await?;
        let t = j["access_token"].as_str().ok_or("No access token")?.to_string();
        self.set_scopes(email, j["scope"].as_str().unwrap_or(""));
        self.set_token(email, t.clone(), j["expires_in"].as_u64().unwrap_or(3600));
        Ok(t)
    }

    fn limit(&self, email: &str) -> Arc<Limits> {
        self.limits.lock().unwrap().entry(email.into()).or_insert_with(|| Arc::new(Limits::new())).clone()
    }

    /// Reserve just before each HTTP attempt, not before waiting for a slot or a token.
    /// Background work may use 60 % of a minute and 150 of a second's 250 units: a send costs 100
    /// and must always have room.
    async fn reserve(&self, email: &str, cost: u32, bg: bool) -> Instant {
        let (cap, burst) = if bg { (self.per_min * 6 / 10, 150) } else { (self.per_min, 250) };
        loop {
            let wait = {
                let mut all = self.spent.lock().unwrap();
                let q = all.entry(email.into()).or_default();
                let now = Instant::now();
                while q.front().map(|(t, _)| now.duration_since(*t) >= Duration::from_secs(60)).unwrap_or(false) {
                    q.pop_front();
                }
                let mut minute = cost;
                let mut second = cost;
                let mut delay = Duration::ZERO;
                // Include a little headroom for scheduling between reservation and dispatch.
                let window = Duration::from_millis(1020);
                for &(t, units) in q.iter().rev() {
                    let age = now.duration_since(t);
                    minute += units;
                    if minute > cap {
                        delay = delay.max(Duration::from_secs(60) - age);
                        break;
                    }
                    if age < window && second <= burst {
                        second += units;
                        if second > burst { delay = window - age; }
                    }
                }
                if delay.is_zero() {
                    q.push_back((now, cost));
                    return now;
                }
                delay
            };
            tokio::time::sleep(wait).await;
        }
    }

    /// The request goes out now, not when its units were reserved.
    fn restamp(&self, email: &str, reserved: Instant, cost: u32) {
        let mut all = self.spent.lock().unwrap();
        let q = all.entry(email.into()).or_default();
        if let Some(i) = q.iter().position(|&entry| entry == (reserved, cost)) {
            q.remove(i);
        }
        q.push_back((Instant::now(), cost));
    }

    /// True while Gmail has told us to slow down for this account.
    pub fn cooling(&self, email: &str) -> bool {
        self.cooldown.lock().unwrap().get(email).map(|t| *t > Instant::now()).unwrap_or(false)
    }

    pub async fn call(&self, email: &str, method: reqwest::Method, path: &str, body: Option<&Value>, bg: bool) -> Result<Value, ApiError> {
        self.run(email, method, path, body, bg, false).await
    }

    /// `quick`: someone is looking at the screen, so give up after 2 tries of 12 s.
    /// Delivery uses send_message instead: retrying a POST here could send twice.
    async fn run(&self, email: &str, method: reqwest::Method, path: &str, body: Option<&Value>, bg: bool, quick: bool) -> Result<Value, ApiError> {
        check_path(path).map_err(|message| ApiError { status: 400, message })?;
        if bg && self.cooling(email) {
            return Err(ApiError { status: 429, message: format!("{email}: waiting for Gmail quota") });
        }
        let limits = self.limit(email);
        // A lost answer for an archive may already have been undone on a
        // different device. Reconcile history before replaying the change.
        let change = method == reqwest::Method::POST && path.starts_with("/threads/") && path.ends_with("/modify");
        // The history poll is cheap and brings new mail. It must not queue behind body reads
        // that hold the background slots while they wait for quota.
        let poll = bg && path.starts_with("/history");
        let tries = if quick { 2 } else { 4 };
        let mut wait = 0;
        for attempt in 0..tries {
            if wait > 0 {
                tokio::time::sleep(Duration::from_secs(wait)).await;
            }
            if poll { self.reserve(email, cost(&method, path), bg).await; }
            let _permits = limits.acquire(bg && !poll).await;
            let tok = self.token(email).await.map_err(|m| ApiError { status: 401, message: m })?;
            let mut rb = self.http.request(method.clone(), format!("{GMAIL}{path}")).bearer_auth(tok);
            if quick {
                rb = rb.timeout(Duration::from_secs(12));
            }
            if let Some(b) = body {
                rb = rb.json(b);
            }
            if !poll { self.reserve(email, cost(&method, path), bg).await; }
            let r = match rb.send().await {
                Ok(r) => r,
                Err(_) if !change && attempt + 1 < tries => {
                    wait = (wait * 2).max(1);
                    continue;
                }
                Err(e) if change && e.is_connect() => return Err(ApiError { status: 0, message: NO_CONNECTION.into() }),
                Err(e) => return Err(ApiError { status: 0, message: format!("Network: {e}") }),
            };
            let status = r.status().as_u16();
            if std::env::var_os("MAILVIEW_DEBUG").is_some() {
                eprintln!("{} {} -> {}", method, path.split('?').next().unwrap_or(""), status);
            }
            if status == 429 || status >= 500 {
                if !change && attempt + 1 < tries {
                    wait = (wait * 2).max(1);
                    continue;
                }
                if status == 429 {
                    self.cooldown.lock().unwrap().insert(email.into(), Instant::now() + Duration::from_secs(60));
                }
            }
            if status == 401 {
                self.forget(email);
                if attempt == 0 { continue; }
            }
            if !(200..300).contains(&status) {
                let j: Value = r.json().await.unwrap_or(Value::Null);
                let msg = j["error"]["message"].as_str().unwrap_or("").to_string();
                if std::env::var_os("MAILVIEW_DEBUG").is_some() { eprintln!("  error: {msg}"); }
                let quota = status == 429 || msg.contains("Quota exceeded") || msg.contains("Rate Limit");
                if quota {
                    self.cooldown.lock().unwrap().insert(email.into(), Instant::now() + Duration::from_secs(60));
                }
                return Err(ApiError { status: if quota { 429 } else { status }, message: if quota { format!("{email}: Gmail asked us to slow down. Mailview waits one minute.") } else { format!("Gmail ({email}): {status} {msg}") } });
            }
            if status == 204 {
                return Ok(Value::Null);
            }
            return r.json().await.map_err(|e| ApiError { status, message: e.to_string() });
        }
        Err(ApiError { status: 0, message: "Gmail did not answer".into() })
    }

    /// Err means no submission; None means the POST may have committed. In particular,
    /// even a quota error can come from a gateway after Gmail accepted the message.
    pub async fn send_message(&self, email: &str, raw: &[u8], thread_id: Option<&str>, draft: Option<&str>, before_post: impl FnOnce() -> Res<()>) -> Res<Option<Value>> {
        let mut token = self.token(email).await?;
        let mut meta = match thread_id { Some(t) => json!({ "threadId": t }), None => json!({}) };
        let request = if raw.len() > 3_000_000 {
            let boundary = format!("mv{}", rand::random::<u64>());
            let mut body = format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: message/rfc822\r\n\r\n").into_bytes();
            body.reserve(raw.len() + boundary.len() + 8);
            body.extend_from_slice(raw);
            body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
            self.http.post("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart")
                .header("Content-Type", format!("multipart/related; boundary={boundary}")).body(body)
        } else {
            meta["raw"] = Value::String(b64url(raw));
            self.http.post(format!("{GMAIL}/messages/send")).json(&meta)
        };
        #[cfg(feature = "testkit")]
        let request = match std::env::var("MAILVIEW_TEST_SEND_TIMEOUT_MS").ok().and_then(|s| s.parse().ok()) {
            Some(ms) => request.timeout(Duration::from_millis(ms)),
            None => request,
        };
        let reserved = self.reserve(email, 100, false).await;
        // Build even a large upload before checking: keep the interval from
        // the last draft read to submission small. The GET needs its own slot.
        if let Some(id) = draft.filter(|d| !d.is_empty()) {
            match self.get_as(email, &format!("/drafts/{}?format=minimal", urlencoding::encode(id)), false).await {
                Ok(d) if d["id"] == id => {}
                Err(e) if e.status == 404 => return Err(crate::DRAFT_GONE.into()),
                Err(e) if (400..500).contains(&e.status) => return Err(e.message),
                _ => return Err("Network: Could not confirm the draft.".into()),
            }
        }
        let limits = self.limit(email);
        let _permits = limits.acquire(false).await;
        self.restamp(email, reserved, 100);
        // From here on there is no wait for quota: after a crash the send counts as posted.
        before_post()?;
        for attempt in 0..2 {
            let post = request.try_clone().ok_or("Cannot prepare the send request.")?.bearer_auth(&token);
            let r = match post.send().await {
                Ok(r) => r,
                Err(e) if e.is_connect() => return Err(format!("Network: {e}")),
                Err(_) => return Ok(None),
            };
            match r.status().as_u16() {
                401 => {
                    // An authentication rejection precedes delivery. Refresh only once.
                    self.forget(email);
                    if attempt == 0 { token = self.token(email).await?; }
                }
                429 => {
                    let j = r.json::<Value>().await.unwrap_or_default();
                    let error = &j["error"];
                    if error["status"] == "RESOURCE_EXHAUSTED" || error["errors"].as_array().into_iter().flatten().any(|e|
                        matches!(e["reason"].as_str(), Some("rateLimitExceeded" | "userRateLimitExceeded" | "RESOURCE_EXHAUSTED")))
                    {
                        self.cooldown.lock().unwrap().insert(email.into(), Instant::now() + Duration::from_secs(60));
                        return Err(RATE_LIMIT.into());
                    }
                    return Ok(None);
                }
                200..=299 => {
                    return Ok(r.json::<Value>().await.ok().filter(|j| {
                        ["id", "threadId"].iter().all(|k| j[*k].as_str().is_some_and(|v| !v.is_empty()))
                    }));
                }
                400 | 403 | 404 | 413 => {
                    let status = r.status();
                    let j = r.json::<Value>().await.unwrap_or_default();
                    return Err(format!("Gmail ({email}): {status} {}", j["error"]["message"].as_str().unwrap_or("")));
                }
                _ => return Ok(None),
            }
        }
        Err("Gmail rejected the sign-in. Sign in again.".into())
    }

    // Gmail message headers are immutable. Re-list Sent on every check, but
    // spend metadata quota only on new IDs. Never cache a failed lookup.
    pub async fn sent_matches(&self, email: &str, mid: &str, id: &str, bg: bool) -> Res<bool> {
        if let Some(found) = self.sent_headers.lock().unwrap().get(email).and_then(|m| m.get(mid)) {
            return Ok(found == id);
        }
        let path = format!("/messages/{mid}?format=metadata&metadataHeaders=From&metadataHeaders=X-Mailview-Send-Id");
        let h = self.get_as(email, &path, bg).await?;
        if h["id"] != mid || !h["payload"]["headers"].is_array() {
            return Err("Could not check Gmail Sent.".into());
        }
        let found = crate::header(&h["payload"]["headers"], "X-Mailview-Send-Id");
        let matches = found == id;
        let mut cache = self.sent_headers.lock().unwrap();
        let headers = cache.entry(email.into()).or_default();
        if headers.len() >= 200 { headers.clear(); }
        headers.insert(mid.into(), found.into());
        Ok(matches)
    }

    pub async fn get(&self, email: &str, path: &str) -> Result<Value, ApiError> {
        self.call(email, reqwest::Method::GET, path, None, false).await
    }
    /// Background read: lower share of the quota, skipped while Gmail says slow down.
    pub async fn get_bg(&self, email: &str, path: &str) -> Result<Value, ApiError> {
        self.call(email, reqwest::Method::GET, path, None, true).await
    }
    /// List and conversation reads: background sync, or a quick read for the screen.
    pub async fn get_as(&self, email: &str, path: &str, bg: bool) -> Result<Value, ApiError> {
        self.run(email, reqwest::Method::GET, path, None, bg, !bg).await
    }
    pub async fn post(&self, email: &str, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.call(email, reqwest::Method::POST, path, Some(body), false).await
    }
}

/// Gmail quota units per call (developers.google.com/gmail/api/reference/quota).
fn cost(method: &reqwest::Method, path: &str) -> u32 {
    let p = path.split('?').next().unwrap_or("");
    if p.starts_with("/history") { 2 }
    else if p == "/profile" || p.starts_with("/settings/") { 1 }
    else if p == "/messages/send" { 100 }
    else if p.starts_with("/messages") { 5 }
    else if method == reqwest::Method::POST || p.starts_with("/threads") { 10 }
    else { 10 }
}

/// Per-user units per minute for this OAuth project. Google's default is 15,000;
/// set "quotaPerMinute" in ~/.config/mailview/config.json if the project has less.
fn quota_per_min() -> u32 {
    crate::config()["quotaPerMinute"].as_u64()
        .map(|n| n as u32)
        .unwrap_or(DEFAULT_QUOTA)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    #[test]
    fn ids_stay_in_one_segment() {
        for bad in ["", "../drafts/send?x=", "x/y", "x?y", "x#y", "%2e%2e", "x\\y", "x\n", &"a".repeat(65)] {
            assert!(check_id(bad).is_err(), "{bad:?}");
        }
        for path in ["/threads/../drafts/send?x=/modify", "/messages/a/attachments/../b", "/drafts/a/b", "/threads//modify"] {
            assert!(check_path(path).is_err(), "{path}");
        }
        for path in ["/threads/19a2b3c4d5e6f7a8?format=full", "/threads/a-B_0/modify", "/drafts/r-123", "/messages/send",
            &format!("/messages/abc/attachments/{}", "a".repeat(300))] {
            check_path(path).unwrap();
        }
    }

    #[test]
    fn client_requires_a_google_id_and_printable_secret() {
        let id = "123-abc_DEF.456.apps.googleusercontent.com";
        assert!(validate_client(id, &"~".repeat(200)).is_ok());
        for bad in ["", ".apps.googleusercontent.com", "xyz.apps.googleusercontent.com.evil",
            "xyz.apps.googleusercontent.com\n", "a/b.apps.googleusercontent.com", "ä.apps.googleusercontent.com"] {
            assert!(validate_client(bad, "x").is_err());
        }
        for bad in ["", "\t", "line\nbreak", "\x7f", "é", &"x".repeat(201)] {
            assert!(validate_client(id, bad).is_err());
        }
    }

    #[test]
    fn keychain_input_is_one_update_command() {
        let line = keychain_command("mailview", "refresh:alex+mail@example.com", "A\n\" ").unwrap();
        assert_eq!(line, "add-generic-password -U -s \"mailview\" -a \"refresh:alex+mail@example.com\" -X 410a2220\n");
        assert!(keychain_command("mailview", "refresh:pat.o'neil@example.com", "x").is_ok());
        assert!(keychain_command("mailview", "client-secret", &"x".repeat(2000)).is_err());
        for bad in ["", "-w", "a b", "a\nquit", "a\"b", "a\\b"] {
            assert!(keychain_command(bad, "client-secret", "x").is_err());
            assert!(keychain_command("mailview", bad, "x").is_err());
        }
    }

    #[test]
    fn failed_keychain_update_only_rolls_back_its_own_client_id() {
        let mut map = serde_json::Map::new();
        map.insert("clientId".into(), json!("new"));
        map.insert("theme".into(), json!("night"));
        restore_client_id(&mut map, "new", Some(&json!("old")));
        assert_eq!(map["clientId"], "old");
        restore_client_id(&mut map, "new", None);
        assert_eq!(map["clientId"], "old");
        restore_client_id(&mut map, "old", None);
        assert_eq!(Value::Object(map), json!({"theme":"night"}));
    }

    #[tokio::test]
    async fn a_send_goes_out_while_background_work_uses_all_it_may() {
        let id = "123-abc.apps.googleusercontent.com".to_string();
        let mut gmail = Gmail::new(OAuthClient { id, secret: "x".into(), source: "test" }).unwrap();
        gmail.per_min = 15_000;
        let busy = futures::future::join_all((0..3).map(|_| async {
            loop { gmail.reserve("a@example.com", 10, true).await; }
        }));
        let send = async {
            tokio::time::sleep(Duration::from_millis(1200)).await;
            let start = Instant::now();
            gmail.reserve("a@example.com", 100, false).await;
            start.elapsed()
        };
        tokio::select! {
            _ = busy => unreachable!(),
            waited = tokio::time::timeout(Duration::from_secs(4), send) => {
                assert!(waited.expect("the send never got room") < Duration::from_millis(1500));
            }
        }
    }

    #[tokio::test]
    async fn prefetch_leaves_three_slots_for_taps() {
        let limits = Limits::new();
        let mut active = Vec::new();
        for _ in 0..3 {
            active.push(limits.acquire(true).now_or_never().unwrap());
        }
        let fourth = limits.acquire(true);
        tokio::pin!(fourth);
        assert!(futures::poll!(&mut fourth).is_pending());
        for _ in 0..3 {
            active.push(limits.acquire(false).now_or_never().unwrap());
        }
        assert!(limits.acquire(false).now_or_never().is_none());
        drop(active.remove(0));
        assert!(futures::poll!(&mut fourth).is_ready());
    }
}
