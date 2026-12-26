//! Tailnet access: the same UI and commands over HTTP on 127.0.0.1:7811.
//!
//! Tailscale Serve puts HTTPS on the ts.net name in front of it (tailnet only, never
//! Funnel). Other devices (a second Mac, a phone as a PWA) call this server; the Google
//! tokens and the mail cache never leave this computer.
//!
//! A device must be paired once with a 6-digit code made on this computer (Settings →
//! Other devices, or `mailview pair`). It gets independent keys in an HttpOnly cookie
//! and origin-local storage. Only hashes go in `devices.json` (mode 600). The device is also
//! bound to the Tailscale login that paired it (the `Tailscale-User-Login` header that
//! Serve adds), so a key copied to a node of another tailnet user does not work.

use crate::gmail::{b64url, Res};
use crate::{config, data_dir, now_ms, App, SendReq};
use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use flate2::{write::GzEncoder, Compression};
use rand::Rng;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::convert::Infallible;
use std::io::Write;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, OnceCell, Semaphore};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

/// Local port. Only 127.0.0.1 listens; Tailscale Serve is the only way in from other devices.
pub const PORT: u16 = 7811;
#[cfg(feature = "testkit")]
use crate::testkit::port;
#[cfg(not(feature = "testkit"))]
fn port() -> u16 { PORT }
/// HTTPS port on the ts.net name (`tailscale serve --bg --https=7443 http://127.0.0.1:7811`).
pub const HTTPS_PORT: u16 = 7443;
const COOKIE: &str = "mv_dev";
const KEY_HEADER: &str = "x-mailview-key";
const RELOAD: &str = "Mailview changed. Reload this page or update the linked app. Check Sent and Send later before sending again.";
const CODE_TTL_MS: i64 = 5 * 60_000;
const MAX_TRIES: u32 = 5;
/// Events the remote page gets. Claude's open-draft / open-thread / open-event stay on this computer.
const EVENTS: [&str; 5] = ["changed", "status", "notice", "offline", "chats"];
/// Files anyone may load, so the pair page and the home-screen icon work before pairing.
/// The React screen (`react/…`, built into `ui/react`) is not listed: `index.html` itself
/// requires a paired device, and `asset` then serves those files from the Tauri asset resolver.
const PUBLIC: [&str; 12] = [
    "pair.html", "pair.js", "app.css", "manifest.webmanifest", "sw.js",
    "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png",
    "fonts/SourceSans3-VariableFont_wght.ttf", "fonts/EBGaramond-Medium.ttf", "fonts/JetBrainsMono-Regular.ttf", "fonts/JetBrainsMono-Medium.ttf",
];
const CSP: &str = "default-src 'self'; img-src * data: blob: cid:; style-src 'self' 'unsafe-inline'; font-src 'self' data: https:; frame-src 'self' about: blob:; script-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";

#[derive(Serialize, Deserialize, Clone)]
struct Device {
    id: String,
    name: String,
    /// SHA-256 (hex) of the device key. The key itself is only in the device's cookie.
    hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_hash: Option<String>,
    /// Tailscale login that paired the device.
    login: String,
    created: i64,
    seen: i64,
}

struct Pairing {
    code: String,
    until: i64,
    tries: u32,
}

#[derive(Default)]
struct PairingState {
    current: Option<Pairing>,
    blocked: Option<(String, i64)>,
    /// Keys issued to an old pairing and not used yet: (device hash, key hash).
    issued: Vec<(String, String)>,
}

/// All read-modify-write operations use the same lock, including revocation and last use.
struct Devices {
    path: std::path::PathBuf,
    state: Mutex<PairingState>,
}

static DEVICES: LazyLock<Devices> = LazyLock::new(|| Devices::new(data_dir().join("devices.json")));
static BUS: OnceLock<broadcast::Sender<String>> = OnceLock::new();

fn sha_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
/// Compare without an early exit, so timing does not tell how many digits were right.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The tailnet URL, from the Tailscale app on this computer. Empty when Tailscale is not running.
pub fn url() -> String {
    static URL: Mutex<Option<(Instant, String)>> = Mutex::new(None);
    if let Some(u) = config()["remoteUrl"].as_str().filter(|s| !s.is_empty()) {
        return u.to_string();
    }
    if cfg!(feature = "testkit") { return String::new(); }
    let mut cached = URL.lock().unwrap();
    if let Some((at, name)) = cached.as_ref() {
        if !name.is_empty() || at.elapsed() < Duration::from_secs(5) {
            return name.clone();
        }
    }
    let mut url = String::new();
    for bin in ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/usr/bin/tailscale"] {
        let Ok(out) = std::process::Command::new(bin).args(["status", "--json"]).output() else { continue };
        let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) else { continue };
        if let Some(name) = v["Self"]["DNSName"].as_str().map(|n| n.trim_end_matches('.')).filter(|n| !n.is_empty()) {
            url = format!("https://{name}:{HTTPS_PORT}/");
            break;
        }
    }
    *cached = Some((Instant::now(), url.clone()));
    url
}

/// A new one-time pairing code, valid 5 minutes. A new code replaces the old one.
pub fn new_code() -> Value {
    let code = format!("{:06}", rand::thread_rng().gen_range(0..1_000_000u32));
    let until = now_ms() + CODE_TTL_MS;
    DEVICES.state.lock().unwrap().current = Some(Pairing { code: code.clone(), until, tries: 0 });
    json!({ "code": code, "expires": until, "url": url() })
}

struct DeviceKeys {
    cookie: String,
    key: String,
}

enum Access {
    Page,
    Upgrade,
    Command,
}

const MAX_ISSUED: usize = 32;

impl Devices {
    fn new(path: std::path::PathBuf) -> Self {
        Self { path, state: Mutex::default() }
    }

    fn load(&self) -> Res<Vec<Device>> {
        crate::extras::read_list(&self.path)
    }

    fn pair(&self, code: &str, name: &str, login: &str) -> Res<DeviceKeys> {
        let mut state = self.state.lock().unwrap();
        let Some(p) = state.current.as_mut() else { return Err("There is no pairing code. Make one on the host Mac first.".into()) };
        let now = now_ms();
        if !(0..CODE_TTL_MS).contains(&now.saturating_sub(p.until - CODE_TTL_MS)) {
            state.current = None;
            return Err("The code expired. Make a new one on the host Mac.".into());
        }
        let digits: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
        if !same(&p.code, &digits) {
            p.tries += 1;
            if p.tries >= MAX_TRIES {
                state.current = None;
                state.blocked = Some((login.into(), now));
                return Err("Too many wrong codes. Make a new one on the host Mac.".into());
            }
            return Err("Wrong code. Try again.".into());
        }
        let mut list = self.load()?;
        let keys = DeviceKeys { cookie: b64url(&rand::random::<[u8; 32]>()), key: b64url(&rand::random::<[u8; 32]>()) };
        let name: String = name.trim().chars().filter(|c| !c.is_control()).take(40).collect();
        list.push(Device {
            id: b64url(&rand::random::<[u8; 6]>()),
            name: if name.is_empty() { "Device".into() } else { name },
            hash: sha_hex(&keys.cookie),
            key_hash: Some(sha_hex(&keys.key)),
            login: login.to_string(),
            created: now,
            seen: now,
        });
        crate::extras::save_json(&self.path, &list)?;
        state.current = None;
        Ok(keys)
    }

    fn unpair(&self, id: &str) -> Res<()> {
        let _lock = self.state.lock().unwrap();
        let mut list = self.load()?;
        list.retain(|d| d.id != id);
        crate::extras::save_json(&self.path, &list)
    }

    fn status(&self) -> Value {
        let state = self.state.lock().unwrap();
        let blocked = state.blocked.as_ref().map(|(login, at)| json!({"login":login, "at":at}));
        match self.load() {
            Ok(list) => json!({
                "devices": list.iter().map(|d| json!({ "id": d.id, "name": d.name, "login": d.login, "created": d.created, "seen": d.seen, "old": d.key_hash.is_none() })).collect::<Vec<_>>(),
                "blocked": blocked,
            }),
            Err(e) => json!({"error":e, "blocked":blocked}),
        }
    }

    fn authorize(&self, h: &HeaderMap, access: Access) -> Result<String, Response> {
        let denied = || err(StatusCode::UNAUTHORIZED, "This device is not paired. Pair it again on the host Mac.");
        let hash = sha_hex(&cookie_key(h).ok_or_else(denied)?);
        let login = ts_login(h);
        let mut state = self.state.lock().unwrap();
        let storage_error = |e: String| err(StatusCode::INTERNAL_SERVER_ERROR, &e);
        let mut list = self.load().map_err(storage_error)?;
        let d = list.iter_mut().find(|d| same(&d.hash, &hash)).ok_or_else(denied)?;
        if login.is_empty() || !d.login.eq_ignore_ascii_case(&login) { return Err(denied()); }
        match access {
            Access::Page => return Ok(hash),
            // Each caller gets its own key. The first one used wins and the others die, so
            // a second holder of the old cookie can never share the pairing unseen.
            Access::Upgrade if d.key_hash.is_none() => {
                let key = b64url(&rand::random::<[u8; 32]>());
                if state.issued.len() >= MAX_ISSUED { state.issued.remove(0); }
                state.issued.push((hash, sha_hex(&key)));
                return Ok(key);
            }
            Access::Upgrade => return Err(denied()),
            Access::Command => {}
        }
        let supplied = h.get(KEY_HEADER).and_then(|v| v.to_str().ok());
        let upgrading = d.key_hash.is_none();
        if let Some(expected) = &d.key_hash {
            if !supplied.is_some_and(|k| same(expected, &sha_hex(k))) { return Err(denied()); }
        } else {
            let Some(key) = supplied else { return Err(err(StatusCode::PRECONDITION_REQUIRED, RELOAD)) };
            let key = sha_hex(key);
            if !state.issued.iter().any(|(device, issued)| same(device, &hash) && same(issued, &key)) {
                // The host restarted between issue and first use. No command has run.
                return Err(err(StatusCode::CONFLICT, "The host restarted during the device upgrade. Try again."));
            }
            d.key_hash = Some(key);
        }
        let now = now_ms();
        if upgrading || now.saturating_sub(d.seen) > 60_000 {
            d.seen = d.seen.max(now);
            // Last use is best-effort. Committing the second key is not.
            let saved = crate::extras::save_json(&self.path, &list);
            if upgrading {
                saved.map_err(storage_error)?;
                state.issued.retain(|(device, _)| *device != hash);
            }
        }
        Ok(hash)
    }

    fn still_paired(&self, hash: &str) -> bool {
        let _lock = self.state.lock().unwrap();
        self.load().is_ok_and(|list| list.iter().any(|d| d.hash == hash))
    }
}

fn cookie_key(h: &HeaderMap) -> Option<String> {
    h.get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == COOKIE)
        .map(|(_, v)| v.to_string())
}
fn ts_login(h: &HeaderMap) -> String {
    h.get("tailscale-user-login").and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_string()
}

/// Do not look up Tailscale for loopback or an unrelated Host.
fn host_ok(h: &HeaderMap) -> bool {
    host_matches(h, url)
}

fn host_matches(h: &HeaderMap, address: impl FnOnce() -> String) -> bool {
    let Some(host) = h.get(header::HOST).and_then(|v| v.to_str().ok()) else { return false };
    let Ok(authority) = host.parse::<axum::http::uri::Authority>() else { return false };
    if host.contains('@') { return false; }
    let name = authority.host().to_ascii_lowercase();
    if matches!(name.as_str(), "localhost" | "127.0.0.1" | "[::1]") { return true; }
    if !name.ends_with(".ts.net") { return false; }
    let address = address();
    address.is_empty() || reqwest::Url::parse(&address).ok().is_some_and(|u| u.host_str() == Some(&name))
}
/// POSTs need the custom header (a form or a cross-site page cannot set it) and a same-site Origin.
fn post_ok(h: &HeaderMap) -> bool {
    if h.get("x-mailview").and_then(|v| v.to_str().ok()) != Some("1") {
        return false;
    }
    match h.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        None => true,
        Some(o) => {
            let host = h.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
            o.split_once("://").map(|(_, rest)| rest.eq_ignore_ascii_case(host)).unwrap_or(false)
        }
    }
}

fn secure_headers(mut r: Response, html: bool) -> Response {
    let h = r.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    h.insert("x-frame-options", HeaderValue::from_static("SAMEORIGIN"));
    if html {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    }
    r
}
fn err(code: StatusCode, msg: &str) -> Response {
    secure_headers((code, Json(json!({ "error": msg }))).into_response(), false)
}

/// Types the phone must get for the React build. The resolver's guess is the fallback,
/// so existing files (png, html) keep the type they already had.
fn asset_mime(path: &str, fallback: String) -> String {
    if path.ends_with(".webmanifest") {
        return "application/manifest+json".into();
    }
    if path.ends_with(".mjs") || path.ends_with(".js") {
        return "text/javascript".into();
    }
    if path.ends_with(".css") {
        return "text/css".into();
    }
    if path.ends_with(".json") {
        return "application/json".into();
    }
    if path.ends_with(".svg") {
        return "image/svg+xml".into();
    }
    if path.ends_with(".ttf") {
        return "font/ttf".into();
    }
    if path.ends_with(".woff2") {
        return "font/woff2".into();
    }
    fallback
}
fn accepts_gzip(h: &HeaderMap) -> bool {
    let mut wildcard = false;
    for line in h.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()) {
        for entry in line.split(',') {
            let mut fields = entry.split(';');
            let encoding = fields.next().unwrap_or("").trim();
            let allowed = fields.filter_map(|p| p.split_once('='))
                .filter(|(k, _)| k.trim().eq_ignore_ascii_case("q"))
                .all(|(_, v)| v.trim().parse::<f32>().is_ok_and(|q| q > 0.0 && q <= 1.0));
            if encoding.eq_ignore_ascii_case("gzip") { return allowed; }
            if encoding == "*" { wildcard = allowed; }
        }
    }
    wildcard
}

fn gzip(data: &[u8], level: Compression) -> Option<Vec<u8>> {
    let mut out = GzEncoder::new(Vec::new(), level);
    out.write_all(data).ok()?;
    out.finish().ok()
}

struct Representation {
    bytes: Bytes,
    etag: HeaderValue,
}

impl Representation {
    fn new(bytes: Vec<u8>) -> Self {
        // Strong tags describe the bytes on the wire, including the encoding.
        let tag = format!("\"{}\"", b64url(&Sha256::digest(&bytes)));
        Self { bytes: bytes.into(), etag: HeaderValue::from_str(&tag).unwrap() }
    }
}

struct Asset {
    raw: Representation,
    compressed: Option<Representation>,
    mime: String,
}

impl Asset {
    fn new(bytes: Vec<u8>, mime: String) -> Self {
        let compressible = mime.starts_with("text/") || matches!(mime.as_str(),
            "font/ttf" | "application/json" | "application/manifest+json" | "image/svg+xml");
        let compressed = if compressible && bytes.len() > 1024 {
            gzip(&bytes, Compression::default()).map(Representation::new)
        } else { None };
        Self { raw: Representation::new(bytes), compressed, mime }
    }

    fn response(&self, h: &HeaderMap, cacheable: bool) -> Response {
        let gz = self.compressed.as_ref().filter(|_| accepts_gzip(h));
        let data = gz.unwrap_or(&self.raw);
        let matched = cacheable && h.get_all(header::IF_NONE_MATCH).iter().filter_map(|v| v.to_str().ok())
            .flat_map(|line| line.split(',')).map(str::trim)
            .any(|v| v == "*" || data.etag == v.strip_prefix("W/").unwrap_or(v));
        let r = if matched { StatusCode::NOT_MODIFIED.into_response() } else { data.bytes.clone().into_response() };
        let mut r = secure_headers(r, self.mime.starts_with("text/html"));
        let headers = r.headers_mut();
        headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        if let Ok(v) = HeaderValue::from_str(&self.mime) {
            headers.insert(header::CONTENT_TYPE, v);
        }
        if gz.is_some() {
            headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        if cacheable {
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
            headers.insert(header::ETAG, data.etag.clone());
        }
        r
    }
}

async fn asset(app: &App, path: String, h: &HeaderMap) -> Response {
    // Only cache real bundle paths. The resolver otherwise falls back to
    // index.html for arbitrary URLs, including misspelled script names.
    static ASSETS: OnceLock<HashMap<String, OnceCell<Asset>>> = OnceLock::new();
    let assets = ASSETS.get_or_init(|| app.handle.assets());
    let Some(cell) = assets.get(&path) else { return err(StatusCode::NOT_FOUND, "Not found") };
    let cacheable = !matches!(path.as_str(), "pair.html" | "pair.js");
    let result = cell.get_or_try_init(|| async {
        let handle = app.handle.clone();
        tokio::task::spawn_blocking(move || {
            let (bytes, mime) = handle.asset(&path)?;
            Some(Asset::new(bytes, asset_mime(&path, mime)))
        }).await.map_err(|_| ())?.ok_or(())
    }).await;
    match result {
        Ok(a) => a.response(h, cacheable),
        Err(()) => err(StatusCode::INTERNAL_SERVER_ERROR, "Cannot load app file"),
    }
}

fn deny_page(h: &HeaderMap, path: &str) -> Option<Response> {
    if !host_ok(h) {
        return Some(err(StatusCode::MISDIRECTED_REQUEST, "Wrong host"));
    }
    if path.contains("..") {
        return Some(err(StatusCode::NOT_FOUND, "Not found"));
    }
    if !PUBLIC.contains(&path) {
        if let Err(r) = DEVICES.authorize(h, Access::Page) {
            return Some(if path == "index.html" && r.status() == StatusCode::UNAUTHORIZED {
                secure_headers(Redirect::to("/pair").into_response(), false)
            } else { r });
        }
    }
    None
}

async fn page(State(app): State<Arc<App>>, h: HeaderMap, path: Option<Path<String>>) -> Response {
    let mut p = path.map(|Path(p)| p).unwrap_or_default();
    if p.is_empty() { p = "index.html".into(); }
    if p == "pair" { p = "pair.html".into(); }
    if let Some(denied) = deny_page(&h, &p) { return denied; }
    asset(&app, p, &h).await
}
async fn root(state: State<Arc<App>>, h: HeaderMap) -> Response {
    page(state, h, None).await
}
async fn file(state: State<Arc<App>>, h: HeaderMap, path: Path<String>) -> Response {
    page(state, h, Some(path)).await
}

#[derive(Deserialize)]
struct PairReq {
    code: String,
    #[serde(default)]
    name: String,
}
async fn read_body(body: Body, limit: usize, timeout: Duration) -> Result<Bytes, Response> {
    match tokio::time::timeout(timeout, axum::body::to_bytes(body, limit)).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(_)) => Err(err(StatusCode::PAYLOAD_TOO_LARGE, "The request is too large or incomplete.")),
        Err(_) => Err(err(StatusCode::REQUEST_TIMEOUT, "The upload timed out. Try again.")),
    }
}

async fn pair_route(h: HeaderMap, body: Body) -> Response {
    if !host_ok(&h) || !post_ok(&h) {
        return err(StatusCode::FORBIDDEN, "Forbidden");
    }
    let login = ts_login(&h);
    if login.is_empty() {
        return err(StatusCode::FORBIDDEN, "Open Mailview through its tailnet address (https://…ts.net) to pair.");
    }
    let body = match read_body(body, 4096, Duration::from_secs(15)).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let Ok(req) = serde_json::from_slice::<PairReq>(&body) else { return err(StatusCode::BAD_REQUEST, "Bad request") };
    match DEVICES.pair(&req.code, &req.name, &login) {
        Ok(DeviceKeys { cookie, key }) => {
            let mut r = Json(json!({ "ok": true, "key": key })).into_response();
            let c = format!("{COOKIE}={cookie}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict");
            if let Ok(v) = HeaderValue::from_str(&c) {
                r.headers_mut().insert(header::SET_COOKIE, v);
            }
            secure_headers(r, false)
        }
        Err(e) => err(StatusCode::FORBIDDEN, &e),
    }
}

async fn api_response(h: &HeaderMap, ok: Value) -> Response {
    #[derive(Serialize)]
    struct Reply { ok: Value }

    let compress = accepts_gzip(h);
    let encoded = tokio::task::spawn_blocking(move || {
        let bytes = serde_json::to_vec(&Reply { ok }).ok()?;
        if compress && bytes.len() > 1024 {
            if let Some(gz) = gzip(&bytes, Compression::fast()) {
                return Some((gz, true));
            }
        }
        Some((bytes, false))
    }).await;
    let Ok(Some((body, gz))) = encoded else { return err(StatusCode::INTERNAL_SERVER_ERROR, "Cannot encode response") };
    let mut r = secure_headers(body.into_response(), false);
    let headers = r.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if gz { headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip")); }
    r
}

// Body is an unread stream. Authenticate before polling it; keep the permit through
// dispatch so a slow command cannot accumulate unbounded decoded uploads either.
async fn command_args(devices: &Devices, h: &HeaderMap, body: Body) -> Result<(Value, Option<tokio::sync::SemaphorePermit<'static>>), Response> {
    static UPLOADS: Semaphore = Semaphore::const_new(3);
    const SMALL: usize = 1 << 20;
    if !host_ok(h) || !post_ok(h) {
        return Err(err(StatusCode::FORBIDDEN, "Forbidden"));
    }
    let hash = devices.authorize(h, Access::Command)?;
    let len = h.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse::<usize>().ok());
    let (limit, permit) = if len.is_some_and(|n| n <= SMALL) {
        (SMALL, None)
    } else {
        let slot = UPLOADS.try_acquire().map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "Three uploads are in progress. Wait for one to finish and try again."))?;
        (INVOKE_CAP, Some(slot))
    };
    let bytes = read_body(body, limit, Duration::from_secs(12 * 60)).await?;
    if permit.is_some() && !devices.still_paired(&hash) {
        return Err(err(StatusCode::UNAUTHORIZED, "Not paired"));
    }
    let args = if bytes.is_empty() { json!({}) } else {
        serde_json::from_slice(&bytes).map_err(|_| err(StatusCode::BAD_REQUEST, "Bad request"))?
    };
    Ok((args, permit))
}

async fn device_key_route(h: HeaderMap) -> Response {
    if !host_ok(&h) || !post_ok(&h) { return err(StatusCode::FORBIDDEN, "Forbidden"); }
    match DEVICES.authorize(&h, Access::Upgrade) {
        Ok(key) => secure_headers(Json(json!({"key":key})).into_response(), false),
        Err(r) => r,
    }
}

async fn invoke_route(State(app): State<Arc<App>>, Path(cmd): Path<String>, h: HeaderMap, body: Body) -> Response {
    let (args, permit) = match command_args(&DEVICES, &h, body).await {
        Ok(args) => args,
        Err(r) => return r,
    };
    // Its own task: a phone that hangs up must not stop a change between the cache and Gmail.
    match tokio::spawn(async move {
        let _permit = permit;
        dispatch(&app, &cmd, args).await
    }).await {
        Ok(Ok(v)) => api_response(&h, v).await,
        Ok(Err(e)) => err(StatusCode::BAD_REQUEST, &e),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "Mailview could not finish this."),
    }
}

async fn events_route(h: HeaderMap) -> Response {
    if !host_ok(&h) {
        return err(StatusCode::FORBIDDEN, "Forbidden");
    }
    let hash = match DEVICES.authorize(&h, Access::Command) {
        Ok(hash) => hash,
        Err(r) => return r,
    };
    if let Err(e) = crate::get_accounts() { return err(StatusCode::INTERNAL_SERVER_ERROR, &e); }
    let Some(bus) = BUS.get() else { return err(StatusCode::SERVICE_UNAVAILABLE, "Starting") };
    // The stream ends when the device is removed (checked at each event).
    event_stream(bus.subscribe(), move || DEVICES.still_paired(&hash))
}

fn event_stream(rx: broadcast::Receiver<String>, paired: impl Fn() -> bool + Send + 'static) -> Response {
    let s = BroadcastStream::new(rx)
        .take_while(move |_| paired())
        .map(|m| {
            // Lag means we missed updates of any kind. Ask for a full refresh.
            let data = m.unwrap_or_else(|_| r#"{"event":"resync","payload":null}"#.into());
            Ok::<_, Infallible>(Event::default().data(data))
        });
    secure_headers(Sse::new(s).keep_alive(KeepAlive::default()).into_response(), false)
}

pub fn emit(name: &str, payload: &impl Serialize) {
    let Some(bus) = BUS.get() else { return };
    if EVENTS.contains(&name) && bus.receiver_count() > 0 {
        let _ = bus.send(json!({ "event": name, "payload": payload }).to_string());
    }
}

/// Return once the socket is listening. `"remote": false` in config.json turns it off.
pub async fn serve(app: Arc<App>) -> Res<bool> {
    if config()["remote"] == json!(false) {
        return Ok(false);
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port())).await.map_err(|e| format!("Remote server: {e}"))?;
    let _ = BUS.set(broadcast::channel(256).0);
    let router = Router::new()
        .route("/", get(root))
        .route("/api/pair", post(pair_route))
        .route("/api/invoke/device_key", post(device_key_route))
        // Linked apps must not submit a write to a host that ignores the second key.
        .route("/api/paired/device_key", post(device_key_route))
        .route("/api/paired/{cmd}", post(invoke_route))
        .route("/api/invoke/{cmd}", post(invoke_route))
        // An old host ignores delayMs and would send a replay twice. It cannot accept this path.
        .route("/api/invoke/send/queued", post(|state, headers, body| invoke_route(state, Path("send".into()), headers, body)))
        .route("/api/events", get(events_route))
        .route("/{*path}", get(file))
        .layer(axum::middleware::map_response(|r: Response| async {
            // Include errors from axum itself (bad path, method, oversized body).
            if r.headers().contains_key(header::CACHE_CONTROL) { r } else { secure_headers(r, false) }
        }))
        .with_state(app);
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            eprintln!("Remote server: {e}");
        }
    });
    Ok(true)
}

// ---------- commands from the remote page ----------

fn arg<T: DeserializeOwned>(a: &Value, k: &str) -> Res<T> {
    serde_json::from_value(a.get(k).cloned().unwrap_or(Value::Null)).map_err(|e| format!("{k}: {e}"))
}
fn val<T: Serialize>(v: T) -> Res<Value> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}
/// Files from a path on this computer are for Claude drafts here, never for a remote page.
fn no_local_files(req: &SendReq) -> Res<()> {
    if req.uploads.iter().any(|u| u.path.is_some()) {
        return Err("Attach files stored on the host Mac from that Mac.".into());
    }
    Ok(())
}
// Draft metadata travels as JSON inside a string. Never restore a host path,
// including in earlier drafts nested under prior/replaces.
fn strip_upload_paths(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            if let Some(Value::Array(files)) = fields.get_mut("uploads") {
                files.retain(|file| file.get("path").is_none_or(Value::is_null));
            }
            fields.values_mut().for_each(strip_upload_paths);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_upload_paths),
        _ => {}
    }
}

fn remote_drafts(mut saved: Vec<Value>) -> Vec<Value> {
    for draft in &mut saved {
        let Some(meta) = draft.get_mut("meta") else { continue };
        if let Some(raw) = meta.as_str() {
            let Ok(mut parsed) = serde_json::from_str::<Value>(raw) else {
                *meta = Value::Null;
                continue;
            };
            strip_upload_paths(&mut parsed);
            *meta = Value::String(parsed.to_string());
        } else {
            strip_upload_paths(meta);
        }
    }
    saved
}

const ON_HOST_MAC: &str = "Do this on the host Mac. Google sign-in and keys stay on that computer.";

/// Commands that sign in, read a local file, or open or write something on this computer.
/// A paired device must not call these. `save_attachment` writes a file, so it stays here;
/// the paired Mac asks for `attachment_data` and writes the file itself.
pub fn local_only(cmd: &str) -> bool {
    matches!(cmd, "add_account" | "remove_account" | "set_google_client" | "google_client_status"
        | "standby_status" | "set_standby"
        | "slack_connect" | "slack_disconnect" | "read_file" | "save_attachment" | "open_attachment" | "open_link")
}

/// The Tauri commands, for a paired device. Anything that signs in, stores a key, reads a
/// local file or opens something on this computer is refused.
pub async fn dispatch(app: &Arc<App>, cmd: &str, a: Value) -> Res<Value> {
    use crate::{calendar, chat, extras, features};
    // Even commands that don't look up an account must fail closed on a broken list.
    let accounts = crate::get_accounts()?;
    if cmd == "get_accounts" { return val(accounts); }
    drop(accounts);
    let s = |k: &str| arg::<String>(&a, k);
    match cmd {
        "sync_now" => {
            app.wake.notify_one();
            Ok(Value::Null)
        }
        "list" => val(crate::list_rows(app, &s("view")?, &s("account")?, &s("q")?).await?),
        "thread" => {
            let (account, id) = (s("account")?, s("id")?);
            crate::gmail::check_id(&id)?;
            crate::known(&account)?;
            if let Some(v) = crate::current_body(app, &account, &id) {
                return Ok(v);
            }
            crate::fetch_body(app, &account, &id, false).await
        }
        "prefetch_threads" => {
            let items: Vec<(String, String)> = arg(&a, "items")?;
            let app = app.clone();
            tokio::spawn(async move {
                for (acc, id) in items.into_iter().take(10) {
                    if app.store.body(&acc, &id).is_none() {
                        let _ = crate::fetch_body(&app, &acc, &id, true).await;
                    }
                }
            });
            Ok(Value::Null)
        }
        "modify" => val(crate::modify_thread(app, &s("account")?, &s("id")?, arg(&a, "add")?, arg(&a, "remove")?, arg(&a, "trash")?, arg(&a, "untrash")?).await?),
        "send_as" => {
            let account = s("account")?;
            crate::known(&account)?;
            val(crate::send_as_for(app, &account).await?)
        }
        "send" => {
            let req: SendReq = arg(&a, "req")?;
            no_local_files(&req)?;
            crate::send_or_queue(app, req, arg(&a, "delayMs")?).await
        }
        "send_status" => crate::local_send_status(app, &s("sendId")?).await,
        #[cfg(feature = "testkit")]
        "testkit_schedule_send" => {
            let req: SendReq = arg(&a, "req")?;
            no_local_files(&req)?;
            schedule_send_for(app, req, arg(&a, "at")?, arg(&a, "hostOnly")?).await
        }
        "schedule_send" => {
            let req: SendReq = arg(&a, "req")?;
            no_local_files(&req)?;
            crate::validate_send(&req)?;
            features::schedule(app, req, arg(&a, "at")?)
        }
        "save_draft" => {
            let req: SendReq = arg(&a, "req")?;
            no_local_files(&req)?;
            features::save_draft(app, req).await
        }
        "search_local" => val(app.store.search(&s("q")?, &crate::account_list(&s("account")?)?, 200)),
        "suggest" => {
            let p = s("prefix")?;
            val(if p.trim().is_empty() { vec![] } else { app.store.suggest(&p, 8) })
        }
        "snooze" => val(features::snooze(app, &s("account")?, &s("id")?, arg(&a, "until")?, arg::<Option<String>>(&a, "kind")?.as_deref().unwrap_or("snooze")).await?),
        "unsnooze" => val(features::unsnooze(app, &s("account")?, &s("id")?, true).await?),
        "snooze_times" => val(app.store.snoozes().into_iter().map(|(a, id, until, kind)| (format!("{a}|{id}"), (until, kind))).collect::<std::collections::HashMap<_, _>>()),
        // Same checks as the local commands. A paired Mac calls these; paths are already data.
        "list_scheduled" => val(scheduled_rows(app, false)),
        // A path names a file on this Mac. The other device gets the bytes.
        "cancel_scheduled" => {
            let mut req = cancel_local(app, arg(&a, "sid")?)?;
            if req["uploads"].as_array().is_some_and(|l| l.iter().any(|u| u["path"].is_string())) {
                let mut uploads: Vec<crate::extras::Upload> = arg(&req, "uploads")?;
                for u in &mut uploads {
                    let _ = crate::extras::embed_upload_paths(std::slice::from_mut(u));
                    u.path = None;
                }
                req["uploads"] = json!(uploads);
            }
            Ok(req)
        }
        "reschedule_send" => reschedule_local(app, arg(&a, "sid")?, arg(&a, "at")?),
        "unsubscribe_plan" => features::unsubscribe_plan(app, &s("account")?, &s("id")?).await,
        "unsubscribe" => features::unsubscribe(app, &s("account")?, &s("id")?, &s("method")?, &s("review")?, arg(&a, "sendId")?).await,
        "rsvp" => features::rsvp(app, &s("account")?, &s("threadId")?, &s("messageId")?, &s("response")?).await,
        "rsvp_state" => val(features::rsvp_state(app, &s("account")?, &s("uid")?)),
        "open_draft" => features::open_draft(app, &s("account")?, &s("threadId")?).await,
        "delete_draft" => val(features::delete_draft(app, &s("account")?, &s("draftId")?).await?),
        "delete_drafts" => val(features::delete_drafts(app, &s("account")?, &s("threadId")?, arg::<Option<String>>(&a, "messageId")?.as_deref()).await?),
        "restore_drafts" => val(features::restore_drafts(app, &s("account")?, remote_drafts(arg(&a, "saved")?)).await?),
        "attachment_data" => val(features::attachment_data(app, &s("account")?, &s("messageId")?, &s("id")?).await?),
        "splits" => val(crate::splits()),
        "mcp_command" => val(crate::mcp_command()),
        "list_waiting" => {
            let days: Option<i64> = arg(&a, "days")?;
            val(extras::waiting(app, &crate::account_list(&s("account")?)?, days.unwrap_or_else(extras::waiting_days)))
        }
        "list_labels" => val(extras::list_labels(app, &s("account")?).await?),
        "create_label" => {
            let account = s("account")?;
            crate::known(&account)?;
            val(features::label_id(app, &account, s("name")?.trim(), true).await?)
        }
        "mute" => val(extras::mute(app, &s("account")?, &s("id")?, arg(&a, "on")?).await?),
        "block" => val(extras::block(app, &s("account")?, &s("id")?, &s("email")?).await?),
        "unblock" => val(extras::unblock(&s("email")?)?),
        "toggle_vip" => val(extras::toggle_vip(&s("email")?)?),
        // Watch or silence one thread. Set here only: a paired Mac keeps its own copy and sends it on.
        "thread_notify_list" => val(extras::thread_notify_map(app)),
        "set_thread_notify" => {
            let (account, id, mode) = (s("account")?, s("id")?, s("mode")?);
            let m = extras::set_thread_notify_here(app, &account, &id, &mode)?;
            Ok(json!({ "account": account, "thread_id": id, "mode": m.as_str() }))
        }
        "person" => val(extras::person(app, &s("email")?, &crate::account_list("all")?)),
        "get_settings" => Ok(extras::get_settings()),
        "set_settings" => {
            // Only the host Mac can choose the people notes folder.
            let mut patch: Value = arg(&a, "patch")?;
            if let Some(m) = patch.as_object_mut() {
                m.remove("vaultPeople");
            }
            extras::set_settings(app, &patch)
        }
        "pending_ops" => val(extras::pending_ops(app)),
        "calendar_status" => val(calendar::status(app).await),
        "list_events" => val(calendar::list(app, &crate::account_list(&s("account")?)?, arg(&a, "from")?, arg(&a, "to")?, arg::<Option<bool>>(&a, "details")?.unwrap_or(false)).await),
        "rsvp_event" => crate::rsvp_event_for(app, &s("account")?, &s("id")?, &s("answer")?).await,
        "invite_context" => calendar::invite_context(app, &s("account")?, &s("uid")?, arg(&a, "organizer")?, arg(&a, "start")?, arg(&a, "end")?).await,
        "create_event" => {
            let r = calendar::create(app, &arg(&a, "req")?).await?;
            app.wake.notify_one();
            Ok(r)
        }
        // Edit and delete: the paired page's own click, same checks as on this computer.
        "update_event" => calendar::update(app, &arg(&a, "req")?).await,
        "delete_event" => val(calendar::delete_checked(app, &s("account")?, &s("id")?, &s("sendUpdates")?).await?),
        "chat_status" => val(chat::status(app).await),
        "chat_list" => val(chat::list(app)),
        "chat_messages" => val(chat::messages(app, &s("account")?, &s("space")?).await?),
        "chat_refresh" => val(chat::refresh(app).await),
        "chat_mark" => val(chat::set_flag(app, &s("account")?, &s("space")?, &s("flag")?, arg(&a, "on")?)?),
        "chat_send" => {
            let thread: Option<String> = arg(&a, "thread")?;
            let r = chat::send(app, &s("account")?, &s("space")?, &s("text")?, thread.as_deref()).await?;
            let _ = chat::refresh(app).await;
            Ok(r)
        }
        "chat_read" => {
            chat::mark_read(app, &s("account")?, &s("space")?, arg(&a, "read")?).await?;
            let _ = app.handle.emit("chats", ());
            Ok(Value::Null)
        }
        "chat_group" => val(chat::set_group(app, &s("account")?, &s("space")?, &s("group")?)?),
        "chat_start" => {
            let r = chat::start(app, &s("account")?, &arg::<Vec<String>>(&a, "emails")?, &s("text")?).await?;
            let _ = chat::refresh(app).await;
            val(r)
        }
        "check_text" => val(crate::grammar::lint(app, &s("text")?)),
        "grammar_ignore_word" => {
            crate::grammar::ignore_word(&s("word")?)?;
            Ok(Value::Null)
        }
        "remote_ping" => Ok(Value::Null),
        // Sorting runs on this Mac (the sort host). The panel on a phone or a paired Mac calls these.
        // They only label, archive, put back, or edit the rules list.
        "sorter_state" => crate::sort::panel::state(app).await,
        "sorter_put_back" => crate::sort::panel::put_back(app, &s("runId")?, &s("account")?, &s("id")?).await,
        "sorter_propose" => crate::sort::panel::propose(app, &s("text")?).await,
        "sorter_add_rule" => crate::sort::panel::add_rule(app, &arg::<Value>(&a, "rule")?, arg::<Option<bool>>(&a, "apply")?.unwrap_or(false)).await,
        "sorter_remove_rule" => crate::sort::panel::remove_rule(arg(&a, "index")?, &s("name")?),
        "sort_preview" => crate::sort::preview(app, &s("account")?, arg::<Option<u32>>(&a, "limit")?.unwrap_or(80) as usize).await,
        "sort_apply" => crate::sort::apply_cmd(app, &s("account")?, arg(&a, "limit")?, arg(&a, "logPath")?).await,
        "sort_undo" => crate::sort::undo(app, arg::<Option<String>>(&a, "runId")?.filter(|s| !s.is_empty())).await,
        "chat_people" => val(chat::find_people(app, &s("account")?, &s("q")?).await?),
        // Read-only, like attachment_data: the bytes of a chat picture or file for the viewer.
        "chat_media" => val(chat::media_b64(app, &s("account")?, &s("resource")?, arg::<Option<bool>>(&a, "thumb")?.unwrap_or(false)).await?),
        // save_attachment stays blocked: a remote caller must not write files on this Mac.
        // A paired Mac fetches bytes with attachment_data and writes them itself.
        cmd if local_only(cmd) => Err(ON_HOST_MAC.into()),
        _ => Err(format!("Unknown command: {cmd}")),
    }
}

/// `mailview pair`: print a pairing code from the running app (local socket, mode 600).
#[cfg(unix)]
pub fn cli() -> i32 {
    use std::io::{BufRead, BufReader, Write};
    let Ok(mut s) = std::os::unix::net::UnixStream::connect(crate::mcp::socket_path()) else {
        eprintln!("Mailview is not running.");
        return 1;
    };
    let _ = writeln!(s, "{}", json!({ "pair": true }));
    let mut line = String::new();
    let _ = BufReader::new(s).read_line(&mut line);
    let v: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
    let Some(code) = v["code"].as_str() else {
        eprintln!("No code: {}", line.trim());
        return 1;
    };
    println!("Pairing code: {code}  (valid 5 minutes, one use)");
    println!("On the other device open {} and type the code.", v["url"].as_str().filter(|u| !u.is_empty()).unwrap_or("the tailnet address"));
    0
}
#[cfg(not(unix))]
pub fn cli() -> i32 {
    1
}

// ---------- Settings → Other devices (this computer only, not callable remotely) ----------

#[tauri::command]
pub fn remote_status() -> Value {
    let mut status = DEVICES.status();
    if let Err(e) = crate::get_accounts() { status["accountError"] = json!(e); }
    status["on"] = json!(config()["remote"] != json!(false));
    status["url"] = json!(url());
    status["port"] = json!(port());
    status["httpsPort"] = json!(HTTPS_PORT);
    status
}
#[tauri::command]
pub fn remote_pair() -> Value {
    new_code()
}
#[tauri::command]
pub fn remote_unpair(id: String) -> Res<()> {
    DEVICES.unpair(&id)
}

// ---------- paired Mac: ask the host Mac for bytes, write the file here ----------

/// The cookie key alone, as older builds store it, so going back to an older app keeps the pairing.
const DEVICE_KEY: &str = "remote-device";
/// `cookie.key`. Used only while its cookie part is the one in DEVICE_KEY.
const DEVICE_KEYS: &str = "remote-device-keys";

/// `https://name.ts.net[:port]` or loopback http (tests). Nothing else: the device key must not be sent elsewhere.
pub fn host_url_ok(u: &str) -> bool {
    let Some((scheme, rest)) = u.split_once("://") else { return false };
    if rest.contains('@') || rest.contains('\\') || rest.contains(' ') { return false; }
    let hostport = rest.split(['/', '?', '#']).next().unwrap_or("");
    if hostport.is_empty() { return false; }
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) if !h.is_empty() && !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => (h, true),
        _ => (hostport, false),
    };
    let host = host.trim_matches(|c| c == '[' || c == ']');
    match scheme {
        "https" => {
            let ok = host.ends_with(".ts.net") && host.len() > ".ts.net".len() && !host.starts_with('.') && !host.contains("..");
            ok && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        }
        "http" => (host == "127.0.0.1" || host == "localhost") && port,
        _ => false,
    }
}

/// This Mac saves files locally but gets attachment bytes from the host Mac.
/// Scheme and host only, so a path in config cannot move the device key off the host Mac.
pub fn host_origin(u: &str) -> Option<String> {
    if !host_url_ok(u) {
        return None;
    }
    let (scheme, rest) = u.split_once("://")?;
    let hostport = rest.split(['/', '?', '#']).next().filter(|s| !s.is_empty())?;
    Some(format!("{scheme}://{hostport}"))
}

pub fn paired_host() -> Option<String> {
    let cfg = config();
    let u = cfg["remoteHost"].as_str().map(str::trim).filter(|s| !s.is_empty())?;
    host_origin(u)
}
pub fn paired_client() -> bool {
    paired_host().is_some()
}

const UPDATE_HOST: &str = "Update Mailview on the host Mac before using this linked app. No command was accepted.";
static LINK_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

impl DeviceKeys {
    fn parse(saved: &str) -> Option<Self> {
        let saved = saved.trim();
        let (cookie, key) = saved.split_once('.').unwrap_or((saved, ""));
        if !device_key_ok(cookie) || (saved != cookie && !device_key_ok(key)) { return None; }
        Some(Self { cookie: cookie.into(), key: key.into() })
    }

    fn load() -> Option<Self> {
        let get = |name| crate::gmail::kc_get(crate::gmail::KC_SERVICE, name);
        let legacy = Self::parse(&get(DEVICE_KEY)?)?;
        Some(get(DEVICE_KEYS).and_then(|s| Self::parse(&s)).filter(|k| k.cookie == legacy.cookie).unwrap_or(legacy))
    }

    fn save(&self) -> Res<()> {
        crate::gmail::kc_set(crate::gmail::KC_SERVICE, DEVICE_KEYS, &format!("{}.{}", self.cookie, self.key))?;
        crate::gmail::kc_set(crate::gmail::KC_SERVICE, DEVICE_KEY, &self.cookie)
    }
}

fn reply_key(body: &Value) -> Res<String> {
    body["key"].as_str().filter(|k| device_key_ok(k)).map(String::from).ok_or_else(|| UPDATE_HOST.into())
}

/// Keep connection failures distinct from refusals and timeouts. Only Down is
/// safe to schedule locally: otherwise both Macs might send the same message.
#[derive(Debug)]
enum HostError {
    Down,
    Unsure,
    TooLarge,
    Rejected(String),
}

impl HostError {
    fn message(self, host: &str) -> String {
        match self {
            Self::Down => format!("Cannot reach {host}. Is it awake and on the tailnet?"),
            Self::Unsure => format!("{host} did not confirm in time. It may have the message: check Send later before you try again."),
            Self::TooLarge => format!("The reply from {host} was too large."),
            Self::Rejected(e) => e,
        }
    }
}

/// Short name from a validated host origin, for display only.
fn host_name(origin: &str) -> &str {
    let authority = origin.split_once("://").map_or(origin, |(_, rest)| rest);
    authority.split(['.', ':']).next().filter(|s| !s.is_empty()).unwrap_or("the host Mac")
}

pub fn host_label() -> String {
    paired_host().as_deref().map(host_name).unwrap_or("the host Mac").to_string()
}

pub fn held_locally_notice(host: &str) -> String {
    format!("{host} could not be reached. Held on this Mac: it sends only while this Mac is awake with Mailview running.")
}


/// Host success stays the host value (a sid number). Down becomes a local hold whose `sid` is still a number.
/// A refusal is an error: do not also hold a copy here.
fn after_host_schedule(answer: Result<Value, HostError>, local: Value, host: &str) -> Res<Value> {
    match answer {
        Ok(v) => Ok(v),
        Err(HostError::Down) if local.is_object() => Ok(local),
        Err(HostError::Down) => Ok(json!({
            "sid": local,
            "local": true,
            "notice": held_locally_notice(host),
        })),
        Err(e) => Err(e.message(host)),
    }
}

/// Host rows stay unmarked. Local rows are marked, even when the sid numbers match.
pub fn merge_scheduled(host: Vec<Value>, local: Vec<Value>) -> Vec<Value> {
    let mut out = Vec::with_capacity(host.len() + local.len());
    for mut row in host {
        if let Some(o) = row.as_object_mut() {
            o.remove("local");
        }
        out.push(row);
    }
    for mut row in local {
        if let Some(o) = row.as_object_mut() {
            o.insert("local".into(), json!(true));
        }
        out.push(row);
    }
    out
}

pub fn scheduled_rows(app: &App, mark_local: bool) -> Vec<Value> {
    app.store
        .scheduled()
        .into_iter()
        .map(|(sid, account, at, summary)| {
            let mut v = json!({
                "sid": sid,
                "account": account,
                "at": at,
                "summary": serde_json::from_str::<Value>(&summary).unwrap_or(Value::Null),
            });
            if mark_local {
                v["local"] = json!(true);
            }
            v
        })
        .collect()
}

pub fn cancel_local(app: &App, sid: i64) -> Res<Value> {
    let req = app.store.take_scheduled(sid)?;
    let _ = app.handle.emit("changed", &req["account"]);
    Ok(req)
}

fn reschedule_local(app: &App, sid: i64, at: i64) -> Res<Value> {
    let account = app.store.reschedule_send(sid, at)?;
    app.send_wake.notify_one();
    let _ = app.handle.emit("changed", &account);
    Ok(json!({ "sid": sid, "at": at }))
}

/// POST to the linked app endpoint. Older hosts cannot execute commands on this path.
/// `host` is an origin (`https://….ts.net:7443` or `http://127.0.0.1:port`).
async fn post_invoke(host: &str, keys: &DeviceKeys, cmd: &str, args: &Value, timeout: Duration, cap: usize) -> Result<(u16, Value), HostError> {
    let origin = host_origin(host).ok_or_else(|| HostError::Rejected("That address is not a Mailview tailnet URL.".into()))?;
    let url = format!("{origin}/api/paired/{cmd}");
    let client = crate::http(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(timeout))
        .map_err(|e| HostError::Rejected(e.to_string()))?;
    let mut request = client.post(&url)
        .header("X-Mailview", "1")
        .header(header::COOKIE, format!("{COOKIE}={}", keys.cookie));
    if !keys.key.is_empty() {
        request = request.header(KEY_HEADER, &keys.key);
    }
    let resp = request.json(args)
        .send()
        .await
        .map_err(|e| if e.is_connect() { HostError::Down } else { HostError::Unsure })?;
    let status = resp.status().as_u16();
    if matches!(status, 404 | 405) { return Err(HostError::Rejected(UPDATE_HOST.into())); }
    if status == 401 { return Err(HostError::Rejected(NOT_PAIRED.into())); }
    if resp.content_length().unwrap_or(0) > cap as u64 {
        return Err(HostError::TooLarge);
    }
    let buf = resp.bytes().await.map_err(|_| HostError::Unsure)?;
    if buf.len() > cap {
        return Err(HostError::TooLarge);
    }
    let body: Value = serde_json::from_slice(&buf).unwrap_or(Value::Null);
    if body.get("ok").is_none() && body.get("error").is_none() && !(200..300).contains(&status) {
        // 502/503/504 come from Tailscale Serve when Mailview on the host Mac is not running.
        return Err(if matches!(status, 502..=504) { HostError::Down } else { HostError::Unsure });
    }
    Ok((status, body))
}

fn decode_invoke(status: u16, body: &Value, host: &str) -> Result<Value, HostError> {
    if status == 502 || status == 503 || status == 504 || status == 0 {
        return Err(HostError::Down);
    }
    if let Some(e) = body.get("error").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        return Err(HostError::Rejected(e.to_string()));
    }
    if !(200..300).contains(&status) {
        return Err(HostError::Rejected(format!("{host} returned {status}")));
    }
    body.get("ok").cloned().ok_or_else(|| HostError::Rejected(format!("{host} did not answer")))
}

const INVOKE_CAP: usize = 48 << 20;

pub async fn invoke_host(cmd: &str, args: &Value) -> Res<Value> {
    invoke_host_for(cmd, args, std::time::Duration::from_secs(60)).await
}

const NOT_PAIRED: &str = "This Mac is not paired. Run mailview pair on the host Mac, then run mailview link <url> <code> here.";

async fn paired_keys(origin: &str) -> Result<DeviceKeys, HostError> {
    let _guard = LINK_LOCK.lock().await;
    let mut keys = DeviceKeys::load().ok_or_else(|| HostError::Rejected(NOT_PAIRED.into()))?;
    if keys.key.is_empty() {
        let (status, body) = post_invoke(origin, &keys, "device_key", &json!({}), Duration::from_secs(20), 4096).await?;
        if status != 200 {
            return Err(HostError::Rejected(body["error"].as_str().unwrap_or(UPDATE_HOST).into()));
        }
        keys.key = reply_key(&body).map_err(HostError::Rejected)?;
        keys.save().map_err(HostError::Rejected)?;
    }
    Ok(keys)
}

async fn linked_post(origin: &str, cmd: &str, args: &Value, timeout: Duration, cap: usize) -> Result<(u16, Value), HostError> {
    let keys = paired_keys(origin).await?;
    let answer = post_invoke(origin, &keys, cmd, args, timeout, cap).await?;
    if answer.0 == 409 {
        // A restart invalidated an unconfirmed key. Do not replay the command.
        let _guard = LINK_LOCK.lock().await;
        if DeviceKeys::load().is_some_and(|saved| saved.cookie == keys.cookie && saved.key == keys.key) {
            crate::gmail::kc_del(crate::gmail::KC_SERVICE, DEVICE_KEYS);
        }
    }
    Ok(answer)
}

/// Same, with a longer wait (the sorter asks a model on the host Mac).
pub async fn invoke_host_for(cmd: &str, args: &Value, timeout: std::time::Duration) -> Res<Value> {
    let origin = paired_host().ok_or(NOT_PAIRED)?;
    invoke_at(&origin, cmd, args, timeout).await.map_err(|e| e.message(host_name(&origin)))
}

async fn invoke_at(origin: &str, cmd: &str, args: &Value, timeout: std::time::Duration) -> Result<Value, HostError> {
    let host = host_name(origin);
    let (status, body) = linked_post(origin, cmd, args, timeout, INVOKE_CAP).await?;
    decode_invoke(status, &body, host)
}

/// Paired Mac: hold the message on the host Mac. Paths become data first.
/// If the host is unreachable, hold it here. Never hold a second copy on a refusal or timeout.
/// `host_only`: an earlier try may already be on the host, so a copy here could send it twice.
pub async fn schedule_send_for(app: &App, mut req: SendReq, at: i64, host_only: bool) -> Res<Value> {
    crate::validate_send(&req)?;
    let Some(origin) = paired_host() else {
        return crate::features::schedule(app, req, at);
    };
    // A second click must not cross the wire while the first is deciding
    // whether the host was unreachable and a local hold is safe.
    static HANDOVER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = HANDOVER.lock().await;
    let id = req.send_id.get_or_insert_with(|| crate::new_message_id(&req.from));
    let id = id.clone();
    if !app.store.can_schedule_on_host(&req)? {
        return crate::features::schedule(app, req, at);
    }
    let first = app.store.begin_handover(&id)?;
    crate::extras::embed_upload_paths(&mut req.uploads)?;
    // Serve answers 502 for a host that is off, but also for one that stopped after it saved
    // the message. Ask first: only a host that was already off makes a copy here safe.
    let (answer, absent) = match invoke_at(&origin, "remote_ping", &json!({}), std::time::Duration::from_secs(20)).await {
        Err(HostError::Down) => (Err(HostError::Down), true),
        _ => {
            let reply = linked_post(&origin, "schedule_send", &json!({"req": &req, "at": at}), std::time::Duration::from_secs(60), INVOKE_CAP).await;
            // A 5xx can come after the row was saved. A 4xx is the host's own no.
            let refused = matches!(reply, Err(HostError::Rejected(_)) | Ok((400..=499, _)));
            let answer = reply.and_then(|(status, body)| decode_invoke(status, &body, host_name(&origin)))
                .map_err(|e| if matches!(e, HostError::Down) { HostError::Unsure } else { e });
            (answer, refused)
        }
    };
    // Only this try's own record: an earlier one may have reached the host.
    if absent && first { app.store.end_handover(&id)?; }
    if host_only || !first {
        return answer.map_err(|e| e.message(host_name(&origin)));
    }
    let local = if matches!(answer, Err(HostError::Down)) { crate::features::schedule(app, req, at)? } else { Value::Null };
    after_host_schedule(answer, local, host_name(&origin))
}

/// Host rows plus anything held on this Mac (marked `local`). Never return a partial list:
/// leaving out the host Mac's rows invites scheduling the same mail again.
pub async fn list_scheduled_for(app: &App) -> Res<Vec<Value>> {
    let local = scheduled_rows(app, false);
    if !paired_client() {
        return Ok(local);
    }
    let host = invoke_host("list_scheduled", &json!({})).await;
    list_after_host(host, local, &host_label())
}

pub fn list_after_host(host: Res<Value>, local: Vec<Value>, label: &str) -> Res<Vec<Value>> {
    match host {
        Ok(Value::Array(rows)) => Ok(merge_scheduled(rows, local)),
        Ok(_) => Err(format!("{label} sent an unexpected answer for Send later.")),
        Err(e) => {
            let here = match local.len() {
                0 => String::new(),
                1 => " 1 message is held on this Mac.".into(),
                n => format!(" {n} messages are held on this Mac."),
            };
            Err(format!("{label} did not answer ({e}), so its Send later list cannot be shown. Messages held there still send.{here}"))
        }
    }
}

/// `local` cancels the row held on this Mac. Otherwise a paired Mac cancels on the host Mac.
/// A matching sid in the other store is a different message.
pub async fn cancel_scheduled_for(app: &App, sid: i64, local: bool) -> Res<Value> {
    if local || !paired_client() {
        return cancel_local(app, sid);
    }
    let mut req = invoke_host("cancel_scheduled", &json!({"sid": sid})).await?;
    // Never read a file of this Mac because the host named it.
    for u in req["uploads"].as_array_mut().into_iter().flatten() {
        if let Some(u) = u.as_object_mut() { u.remove("path"); }
    }
    Ok(req)
}

/// As with cancellation, never fall back to a different queue with the same sid.
pub async fn reschedule_send_for(app: &App, sid: i64, at: i64, local: bool) -> Res<Value> {
    if local || !paired_client() {
        return reschedule_local(app, sid, at);
    }
    invoke_host("reschedule_send", &json!({"sid": sid, "at": at})).await
}

/// JSON body of `/api/invoke/attachment_data` (`{"ok": "<standard base64>"}`).
fn decode_attachment_body(status: u16, body: &Value, host: &str) -> Res<Vec<u8>> {
    if let Some(e) = body.get("error").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        return Err(e.to_string());
    }
    if !(200..300).contains(&status) {
        return Err(format!("{host} returned {status}"));
    }
    let b64 = body.get("ok").and_then(|v| v.as_str()).ok_or_else(|| format!("{host} did not return the attachment"))?;
    crate::attach::decode_standard(b64)
}

/// Bytes of one attachment from the host Mac. The file is written by the caller, on this Mac.
pub async fn attachment_from_host(account: &str, message_id: &str, id: &str) -> Res<Vec<u8>> {
    let origin = paired_host().ok_or("This Mac is not paired with a host. On the host Mac run mailview pair, then here: mailview link <url> <code>")?;
    let host = host_name(&origin);
    let cap = (crate::attach::MAX_BYTES / 3 + 1) * 4 + 256;
    let (status, body) = linked_post(&origin, "attachment_data", &json!({"account": account, "messageId": message_id, "id": id}), Duration::from_secs(120), cap)
        .await
        .map_err(|e| match e {
            HostError::TooLarge => crate::attach::too_big(),
            HostError::Unsure => format!("{host} did not answer in time. Try again."),
            e => e.message(host),
        })?;
    if body.get("ok").and_then(|v| v.as_str()).is_some_and(|s| s.len() > cap) {
        return Err(crate::attach::too_big());
    }
    decode_attachment_body(status, &body, host)
}

fn save_remote_host(url: &str) -> Res<()> {
    let url = host_origin(url).ok_or("That address is not a Mailview tailnet URL.")?;
    crate::extras::update_config(|cfg| {
        cfg.insert("remoteHost".into(), Value::String(url));
        Ok(())
    })
}

fn cookie_from(set_cookie: &str) -> Option<String> {
    Some(set_cookie.split(';').next()?.trim().strip_prefix(&format!("{COOKIE}="))?.to_string())
}

/// `mailview link <url> <code>`: pair this Mac and remember the host Mac.
/// The device key goes to the keychain. It is not printed.
pub fn link_cli() -> i32 {
    let mut args = std::env::args().skip(2);
    let Some(url) = args.next() else {
        eprintln!("Usage: mailview link <url> <code>");
        eprintln!("Run mailview pair on the host Mac. Enter that address and code here.");
        return 1;
    };
    let code: String = args.collect::<Vec<_>>().join("").chars().filter(|c| c.is_ascii_digit()).collect();
    if !host_url_ok(&url) {
        eprintln!("That address is not a Mailview tailnet URL (https://….ts.net).");
        return 1;
    }
    if code.len() != 6 {
        eprintln!("The code is 6 digits.");
        return 1;
    }
    // The running app does the link when it can: an ssh shell cannot write the keychain.
    match link_via_app(&url, &code) {
        Some(Ok(())) => {
            println!("Paired with {}. Attachments save on this Mac.", host_name(&url));
            return 0;
        }
        Some(Err(e)) => {
            eprintln!("{e}");
            return 1;
        }
        None => {}
    }
    let rt = match tokio::runtime::Runtime::new() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    match rt.block_on(link_to(&url, &code)) {
        Ok(()) => {
            println!("Paired with {}. Attachments save on this Mac.", host_name(&url));
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

/// Ask the running app (local socket, mode 600) to link. None: the app is not running.
#[cfg(unix)]
fn link_via_app(url: &str, code: &str) -> Option<Res<()>> {
    use std::io::{BufRead, BufReader, Write};
    let mut s = std::os::unix::net::UnixStream::connect(crate::mcp::socket_path()).ok()?;
    let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(40)));
    writeln!(s, "{}", json!({ "link": { "url": url, "code": code } })).ok()?;
    let mut line = String::new();
    BufReader::new(s).read_line(&mut line).ok()?;
    let v: Value = serde_json::from_str(line.trim()).ok()?;
    if v["ok"] == json!(true) { return Some(Ok(())); }
    // An older app does not know "link": fall back to linking here.
    let e = v["error"].as_str()?.to_string();
    Some(Err(e))
}
#[cfg(not(unix))]
fn link_via_app(_url: &str, _code: &str) -> Option<Res<()>> {
    None
}

/// The app side of `mailview link`: same checks as the CLI.
pub async fn link_checked(url: &str, code: &str) -> Res<()> {
    let code: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if !host_url_ok(url) { return Err("That address is not a Mailview tailnet URL (https://….ts.net).".into()); }
    if code.len() != 6 { return Err("The code is 6 digits.".into()); }
    link_to(url, &code).await
}

async fn link_to(url: &str, code: &str) -> Res<()> {
    let name = std::process::Command::new("hostname")
        .arg("-s")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Mailview".into());
    let client = crate::http(reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(std::time::Duration::from_secs(20))).map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("{}/api/pair", host_origin(url).ok_or("Invalid host address.")?))
        .header("X-Mailview", "1")
        .json(&json!({"code": code, "name": name}))
        .send()
        .await
        .map_err(|_| HostError::Down.message(host_name(url)))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        return Err(body["error"].as_str().unwrap_or(&status.to_string()).to_string());
    }
    let cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(cookie_from)
        .filter(|k| device_key_ok(k))
        .ok_or_else(|| format!("{} did not give a device key.", host_name(url)))?;
    let key = reply_key(&resp.json().await.map_err(|_| UPDATE_HOST)?)?;
    let _guard = LINK_LOCK.lock().await;
    DeviceKeys { cookie, key }.save()?;
    save_remote_host(url)?;
    Ok(())
}
fn device_key_ok(k: &str) -> bool {
    !k.is_empty() && k.len() <= 200 && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn gunzip(r: Response) -> Vec<u8> {
        use std::io::Read;
        assert_eq!(r.headers()[header::CONTENT_ENCODING], "gzip");
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(&bytes[..]).read_to_end(&mut decoded).unwrap();
        decoded
    }

    #[tokio::test]
    async fn revalidate_each_encoding_and_check_device_first() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "localhost".parse().unwrap());
        h.insert(header::ACCEPT_ENCODING, "br, GZIP;q=0.8".parse().unwrap());
        let html = "<p>Mailview</p>".repeat(128);
        let asset = Asset::new(html.as_bytes().to_vec(), "text/html".into());
        let r = asset.response(&h, true);
        assert_eq!(r.status(), StatusCode::OK);
        let tag = r.headers()[header::ETAG].clone();
        assert!(tag.to_str().unwrap().starts_with('"'));
        h.insert(header::IF_NONE_MATCH, tag.clone());
        let cached = asset.response(&h, true);
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        for response in [&r, &cached] {
            let headers = response.headers();
            assert_eq!(headers[header::CACHE_CONTROL], "private, no-cache");
            assert_eq!(headers[header::VARY], "Accept-Encoding");
            assert_eq!(headers[header::ETAG], tag);
            assert_eq!(headers[header::CONTENT_SECURITY_POLICY], CSP);
            assert_eq!(headers["x-frame-options"], "SAMEORIGIN");
            assert_eq!(headers["x-content-type-options"], "nosniff");
            assert_eq!(headers["referrer-policy"], "no-referrer");
        }
        assert!(axum::body::to_bytes(cached.into_body(), 0).await.unwrap().is_empty());
        assert_eq!(gunzip(r).await, html.as_bytes());
        let denied = deny_page(&h, "app.js").unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(denied.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(deny_page(&h, "index.html").unwrap().headers()[header::LOCATION], "/pair");
        assert!(deny_page(&h, "app.css").is_none());
        // Every font that the pair page asks for loads before pairing.
        for font in include_str!("../../ui/app.css").split("url(\"").skip(1).filter_map(|s| s.split('"').next()) {
            assert!(deny_page(&h, font).is_none(), "{font}");
        }
        let pair = asset.response(&h, false);
        assert_eq!(pair.status(), StatusCode::OK);
        assert_eq!(pair.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!pair.headers().contains_key(header::ETAG));
        h.insert(header::ACCEPT_ENCODING, "*, gzip;q=0".parse().unwrap());
        let raw = asset.response(&h, true);
        assert_ne!(raw.headers()[header::ETAG], tag);
        assert!(!raw.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(raw.status(), StatusCode::OK);
        assert_eq!(axum::body::to_bytes(raw.into_body(), 4096).await.unwrap(), html);
    }

    #[tokio::test]
    async fn api_is_never_cacheable_and_only_large_bodies_use_gzip() {
        let mut h = HeaderMap::new();
        h.insert(header::ACCEPT_ENCODING, "gzip".parse().unwrap());
        h.insert(header::IF_NONE_MATCH, "*".parse().unwrap());
        let data = json!({"text":"test".repeat(1024)});
        let r = api_response(&h, data.clone()).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(r.headers()[header::VARY], "Accept-Encoding");
        assert!(!r.headers().contains_key(header::ETAG));
        assert_eq!(serde_json::from_slice::<Value>(&gunzip(r).await).unwrap()["ok"], data);
        let small = api_response(&h, Value::Null).await;
        assert!(!small.headers().contains_key(header::CONTENT_ENCODING));
        let plain = api_response(&HeaderMap::new(), data).await;
        assert!(!plain.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(plain.headers()[header::VARY], "Accept-Encoding");
        assert_eq!(plain.headers()[header::CACHE_CONTROL], "no-store");
    }

    #[tokio::test]
    async fn lagged_stream_refreshes_and_stops_on_revocation() {
        let (tx, rx) = broadcast::channel(1);
        tx.send(r#"{"event":"changed","payload":"lost"}"#.to_owned()).unwrap();
        tx.send(r#"{"event":"status","payload":true}"#.to_owned()).unwrap();
        drop(tx);
        let paired = std::sync::atomic::AtomicBool::new(true);
        let r = event_stream(rx, move || paired.swap(false, std::sync::atomic::Ordering::Relaxed));
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!r.headers().contains_key(header::CONTENT_ENCODING));
        let body = axum::body::to_bytes(r.into_body(), 1024).await.unwrap();
        let text = std::str::from_utf8(&body).unwrap();
        assert!(text.contains(r#""event":"resync""#));
        assert!(!text.contains("status"));
    }

    #[test]
    fn react_build_mime() {
        assert_eq!(asset_mime("react/mailview-ui.js", "x".into()), "text/javascript");
        assert_eq!(asset_mime("react/cache.json", "x".into()), "application/json");
        assert_eq!(asset_mime("app.css", "x".into()), "text/css");
        assert_eq!(asset_mime("icons/icon-180.png", "image/png".into()), "image/png");
    }

    fn test_devices() -> Devices {
        let path = std::env::temp_dir().join(format!("mv-devices-{}.json", rand::random::<u128>()));
        let devices = Devices::new(path);
        devices.state.lock().unwrap().current = Some(Pairing { code: "123456".into(), until: now_ms() + CODE_TTL_MS, tries: 0 });
        devices
    }

    fn headers(cookie: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "localhost".parse().unwrap());
        h.insert("tailscale-user-login", "USER@example.org".parse().unwrap());
        h.insert("x-mailview", "1".parse().unwrap());
        h.insert(header::COOKIE, format!("mv_dev={cookie}").parse().unwrap());
        h
    }

    #[tokio::test]
    async fn paired_commands_require_both_keys_and_revocation_stops_an_open_stream() {
        let devices = test_devices();
        let keys = devices.pair("123456", "Phone", "user@example.org").unwrap();
        let mut h = headers(&keys.cookie);
        let disk = std::fs::read_to_string(&devices.path).unwrap();
        assert!(!disk.contains(&keys.cookie) && !disk.contains(&keys.key));
        assert!(disk.contains(&sha_hex(&keys.key)));
        assert_eq!(devices.authorize(&h, Access::Command).unwrap_err().status(), StatusCode::UNAUTHORIZED);
        assert!(devices.authorize(&h, Access::Upgrade).is_err());
        h.insert(KEY_HEADER, "incorrect".parse().unwrap());
        assert!(devices.authorize(&h, Access::Command).is_err());
        h.insert(KEY_HEADER, keys.key.parse().unwrap());
        let hash = devices.authorize(&h, Access::Command).unwrap();
        h.insert("tailscale-user-login", "other@example.org".parse().unwrap());
        assert!(devices.authorize(&h, Access::Command).is_err());
        let devices = Arc::new(devices);
        let check = devices.clone();
        let (tx, rx) = broadcast::channel(2);
        let stream = event_stream(rx, move || check.still_paired(&hash));
        devices.unpair(&devices.load().unwrap()[0].id).unwrap();
        tx.send("after revocation".into()).unwrap();
        drop(tx);
        assert!(axum::body::to_bytes(stream.into_body(), 1024).await.unwrap().is_empty());
        std::fs::remove_file(&devices.path).unwrap();
    }

    #[test]
    fn legacy_upgrade_is_repeatable_only_until_first_use() {
        let devices = test_devices();
        let legacy = DeviceKeys::parse("legacy_cookie").unwrap();
        assert!(legacy.key.is_empty());
        let mut h = headers(&legacy.cookie);
        crate::extras::save_json(&devices.path, &json!([{
            "id":"d","name":"Phone","hash":sha_hex(&legacy.cookie),"login":"user@example.org","created":1,"seen":i64::MAX
        }])).unwrap();
        assert_eq!(devices.authorize(&h, Access::Command).unwrap_err().status(), StatusCode::PRECONDITION_REQUIRED);
        assert_eq!(devices.status()["devices"][0]["old"], true);
        let other = devices.authorize(&h, Access::Upgrade).unwrap();
        let issued = devices.authorize(&h, Access::Upgrade).unwrap();
        assert_ne!(other, issued);
        h.insert(KEY_HEADER, "not_issued".parse().unwrap());
        assert_eq!(devices.authorize(&h, Access::Command).unwrap_err().status(), StatusCode::CONFLICT);
        h.insert(KEY_HEADER, issued.parse().unwrap());
        std::thread::scope(|scope| {
            for _ in 0..2 {
                scope.spawn(|| assert!(devices.authorize(&h, Access::Command).is_ok()));
            }
        });
        assert_eq!(devices.load().unwrap()[0].seen, i64::MAX);
        assert_eq!(devices.status()["devices"][0]["old"], false);
        assert!(devices.authorize(&h, Access::Upgrade).is_err());
        h.insert(KEY_HEADER, other.parse().unwrap());
        assert_eq!(devices.authorize(&h, Access::Command).unwrap_err().status(), StatusCode::UNAUTHORIZED);
        h.remove(KEY_HEADER);
        assert_eq!(devices.authorize(&h, Access::Command).unwrap_err().status(), StatusCode::UNAUTHORIZED);
        std::fs::remove_file(&devices.path).unwrap();
    }

    #[test]
    fn broken_devices_refuse_edits_and_keep_the_pairing_code() {
        let devices = test_devices();
        std::fs::write(&devices.path, "[{").unwrap();
        let pair = || devices.pair("123456", "Phone", "user@example.org");
        assert!(pair().is_err());
        assert!(devices.unpair("d").is_err());
        assert!(devices.status()["error"].as_str().unwrap().contains("restore"));
        assert!(devices.authorize(&headers("cookie"), Access::Page).is_err());
        assert_eq!(std::fs::read_to_string(&devices.path).unwrap(), "[{");
        std::fs::write(&devices.path, "[]").unwrap();
        assert!(pair().is_ok());
        assert!(pair().is_err());
        std::fs::remove_file(&devices.path).unwrap();
    }

    #[test]
    fn fifth_wrong_code_reports_login_and_time_on_the_host() {
        let devices = test_devices();
        for _ in 0..4 {
            assert!(devices.pair("000000", "Phone", "user@example.org").is_err());
        }
        assert!(devices.status()["blocked"].is_null());
        let start = now_ms();
        assert!(devices.pair("000000", "Phone", "other@example.org").is_err());
        assert!(devices.pair("123456", "Phone", "user@example.org").is_err());
        let blocked = &devices.status()["blocked"];
        assert_eq!(blocked["login"], "other@example.org");
        assert!((start..=now_ms()).contains(&blocked["at"].as_i64().unwrap()));
    }

    #[tokio::test]
    async fn reject_an_unpaired_stream_before_read_and_limit_pairing_to_4k() {
        let devices = test_devices();
        let mut h = headers("unpaired");
        h.insert(header::CONTENT_LENGTH, "41943040".parse().unwrap());
        let body = Body::from_stream(futures::stream::pending::<Result<Bytes, Infallible>>());
        let result = tokio::time::timeout(Duration::from_secs(1), command_args(&devices, &h, body)).await.unwrap();
        assert_eq!(result.unwrap_err().status(), StatusCode::UNAUTHORIZED);
        h.insert(header::CONTENT_LENGTH, "5120".parse().unwrap());
        assert_eq!(pair_route(h, Body::from(vec![0u8; 5120])).await.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn concurrent_uploads_leave_room_for_small_commands() {
        let devices = test_devices();
        let keys = devices.pair("123456", "Phone", "user@example.org").unwrap();
        let mut h = headers(&keys.cookie);
        h.insert(KEY_HEADER, keys.key.parse().unwrap());
        let mut held = vec![];
        for _ in 0..3 {
            held.push(command_args(&devices, &h, Body::from("{}")).await.unwrap());
        }
        let busy = command_args(&devices, &h, Body::from("{}")).await.unwrap_err();
        assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
        h.insert(header::CONTENT_LENGTH, "2".parse().unwrap());
        assert!(command_args(&devices, &h, Body::from("{}")).await.is_ok());
        std::fs::remove_file(&devices.path).unwrap();
    }

    #[test]
    fn restored_metadata_never_imports_host_paths() {
        let files = json!([{"filename":"local","path":"/private/file"},{"filename":"embedded","data":"YWJj"}]);
        let meta = json!({"uploads":files, "prior":{"uploads":files}, "replaces":[{"meta":{"uploads":files}}]});
        let saved = remote_drafts(vec![json!({"raw":"YWJj","meta":meta.to_string()}), json!({"meta":meta})]);
        assert_eq!(saved[0]["raw"], "YWJj");
        let parsed: Value = serde_json::from_str(saved[0]["meta"].as_str().unwrap()).unwrap();
        assert_eq!(parsed, saved[1]["meta"]);
        for group in [&parsed, &parsed["prior"], &parsed["replaces"][0]["meta"]] {
            assert_eq!(group["uploads"], json!([{"filename":"embedded","data":"YWJj"}]));
        }
    }

    #[tokio::test]
    async fn old_host_never_gets_a_linked_write_or_local_fallback() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/api/invoke/{cmd}", post(|| async { Json(json!({"ok": 7})) }))
            .route("/{*path}", get(|| async {}));
        tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        for (saved, cmd) in [("old", "device_key"), ("old.new", "schedule_send")] {
            let key = DeviceKeys::parse(saved).unwrap();
            let e = post_invoke(&origin, &key, cmd, &json!({}), Duration::from_secs(2), 1024).await.unwrap_err();
            assert_eq!(after_host_schedule(Err(e), json!(4), "host").unwrap_err(), UPDATE_HOST);
        }
        assert_eq!(reply_key(&json!({"ok":true})).unwrap_err(), UPDATE_HOST);
    }

    #[test]
    fn code_compare() {
        assert!(same("123456", "123456"));
        assert!(!same("123456", "123457"));
        assert!(!same("123456", "12345"));
    }

    #[test]
    fn host_and_origin() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("host.example.ts.net:7443"));
        assert!(host_matches(&h, String::new));
        assert!(host_matches(&h, || "https://HOST.example.ts.net:7443/".into()));
        assert!(!host_matches(&h, || "https://other.example.ts.net:7443/".into()));
        h.insert("x-mailview", HeaderValue::from_static("1"));
        h.insert(header::ORIGIN, HeaderValue::from_static("https://host.example.ts.net:7443"));
        assert!(post_ok(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("https://evil.example"));
        assert!(!post_ok(&h));
        h.insert(header::HOST, HeaderValue::from_static("evil.example"));
        assert!(!host_ok(&h));
        let mut h2 = HeaderMap::new();
        h2.insert(header::HOST, HeaderValue::from_static("127.0.0.1:7811"));
        assert!(host_ok(&h2) && !post_ok(&h2));
        for name in ["[::1]:7811", "[::1]", "localhost"] {
            h2.insert(header::HOST, name.parse().unwrap());
            assert!(host_ok(&h2));
        }
    }

    #[test]
    fn cookie_parse() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("a=1; mv_dev=abc_DEF-1; b=2"));
        assert_eq!(cookie_key(&h).as_deref(), Some("abc_DEF-1"));
    }

    #[test]
    fn google_setup_stays_on_this_mac() {
        assert!(local_only("set_google_client"));
        assert!(local_only("google_client_status"));
        assert!(local_only("standby_status"));
        assert!(local_only("set_standby"));
        assert!(local_only("add_account"));
    }

    #[test]
    fn save_attachment_stays_on_this_mac() {
        assert!(local_only("save_attachment"));
        assert!(local_only("open_attachment"));
        assert!(!local_only("attachment_data"));
        assert!(!local_only("chat_media"));
        assert!(!local_only("thread"));
    }

    #[test]
    fn host_url_is_tailnet_or_loopback() {
        assert!(host_url_ok("https://host.example.ts.net:7443"));
        assert!(host_url_ok("https://host.example.ts.net:7443/"));
        assert_eq!(host_origin("https://host.example.ts.net:7443/extra").as_deref(), Some("https://host.example.ts.net:7443"));
        assert_eq!(host_name("https://host.example.ts.net:7443"), "host");
        assert!(host_url_ok("http://127.0.0.1:7811"));
        assert!(!host_url_ok("http://host.example.ts.net:7443"));
        assert!(!host_url_ok("https://evil.example/api"));
        assert!(!host_url_ok("https://evil.ts.net.example"));
        assert!(!host_url_ok("http://127.0.0.1.evil.test:7811"));
        assert!(!host_url_ok("https://user:pw@host.example.ts.net:7443"));
        assert!(!host_url_ok("https://.ts.net"));
    }

    #[test]
    fn attachment_body_decodes_and_refuses_errors() {
        use base64::Engine;
        let body = json!({"ok": base64::engine::general_purpose::STANDARD.encode(b"hi")});
        assert_eq!(decode_attachment_body(200, &body, "host").unwrap(), b"hi");
        assert!(decode_attachment_body(400, &json!({"error": "nope"}), "host").is_err());
        assert!(decode_attachment_body(200, &json!({"ok": true}), "host").is_err());
        assert_eq!(cookie_from("mv_dev=abc_DEF-1; Path=/; HttpOnly").as_deref(), Some("abc_DEF-1"));
    }

    #[test]
    fn fallback_only_when_the_host_is_down() {
        let ok = after_host_schedule(Ok(json!(4)), json!(9), "host").unwrap();
        assert_eq!(ok, json!(4), "a host sid stays a number, so the toast is the normal one");
        assert!(ok.get("local").is_none());

        let held = after_host_schedule(Err(HostError::Down), json!(9), "host").unwrap();
        assert_eq!(held["sid"], json!(9));
        assert!(held["sid"].as_i64().is_some(), "local sid stays a number");
        assert_eq!(held["local"], json!(true));
        assert_eq!(
            held["notice"],
            "host could not be reached. Held on this Mac: it sends only while this Mac is awake with Mailview running."
        );

        let err = after_host_schedule(Err(HostError::Rejected("Add a recipient.".into())), json!(9), "host").unwrap_err();
        assert_eq!(err, "Add a recipient.");
        let unsure = after_host_schedule(Err(HostError::Unsure), json!(9), "host").unwrap_err();
        assert!(unsure.contains("host did not confirm") && unsure.contains("check Send later"));
    }

    #[test]
    fn a_down_host_is_an_error_not_a_partial_list() {
        let local = vec![json!({"sid": 1, "account": "a@example.com", "at": 30, "summary": {}})];
        let err = list_after_host(Err(HostError::Down.message("host")), local.clone(), "host").unwrap_err();
        assert!(err.contains("cannot be shown") && err.contains("1 message is held on this Mac"), "{err}");
        let ok = list_after_host(Ok(json!([])), local, "host").unwrap();
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0]["local"], json!(true));
    }

    #[test]
    fn merged_list_marks_only_local_rows() {
        let host = vec![
            json!({"sid": 1, "account": "a@example.com", "at": 10, "summary": {"subject": "Host"}, "local": true}),
            json!({"sid": 2, "account": "a@example.com", "at": 20, "summary": {"subject": "Also host"}}),
        ];
        let local = vec![json!({"sid": 1, "account": "a@example.com", "at": 30, "summary": {"subject": "Here"}})];
        let rows = merge_scheduled(host, local);
        assert_eq!(rows.len(), 3);
        assert!(rows[0].get("local").is_none(), "a host row is not marked, even if it claimed local");
        assert!(rows[1].get("local").is_none());
        assert_eq!(rows[2]["local"], json!(true));
        assert_eq!(rows[2]["sid"], json!(1), "the same sid is a different message");
        assert_eq!(rows[0]["sid"], json!(1));
    }

    #[test]
    fn invoke_body_keeps_a_refusal_apart_from_down() {
        assert_eq!(decode_invoke(200, &json!({"ok": 3}), "host").unwrap(), json!(3));
        let refused = decode_invoke(400, &json!({"error": "Add a recipient."}), "host").unwrap_err();
        assert!(matches!(refused, HostError::Rejected(e) if e == "Add a recipient."));
        assert!(matches!(decode_invoke(502, &json!({"error": "bad gateway"}), "host"), Err(HostError::Down)));
        assert!(matches!(decode_invoke(500, &json!({}), "host"), Err(HostError::Rejected(_))), "a 500 from Mailview itself may have run");
        // A refusal is never permission to hold a second copy, even if it looks like an outage.
        let body = json!({"error": HostError::Down.message("host")});
        assert!(matches!(decode_invoke(400, &body, "host"), Err(HostError::Rejected(_))));
    }

    #[tokio::test]
    async fn invoke_posts_the_device_key_and_a_down_port_is_unreachable() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/paired/{cmd}",
            post(|Path(cmd): Path<String>, headers: HeaderMap, body: Bytes| async move {
                assert_eq!(cmd, "schedule_send");
                assert_eq!(headers.get("x-mailview").and_then(|v| v.to_str().ok()), Some("1"));
                let cookie = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()).unwrap_or("");
                assert!(cookie.contains("mv_dev=testkey"));
                assert!(headers.get(KEY_HEADER).is_some_and(|v| v == "testsecond"));
                let v: Value = serde_json::from_slice(&body).unwrap();
                assert!(v["req"]["uploads"][0]["path"].is_null());
                assert!(v["req"]["uploads"][0]["data"].is_string());
                Json(json!({"ok": 7}))
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let origin = format!("http://127.0.0.1:{port}");
        let keys = DeviceKeys::parse("testkey.testsecond").unwrap();
        let (status, body) = post_invoke(
            &origin,
            &keys,
            "schedule_send",
            &json!({"req": {"uploads": [{"filename": "n.txt", "data": "aGk="}]}, "at": 99}),
            std::time::Duration::from_secs(5),
            1 << 20,
        )
        .await
        .unwrap();
        assert_eq!(decode_invoke(status, &body, host_name(&origin)).unwrap(), json!(7));

        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);
        let err = post_invoke(&format!("http://127.0.0.1:{closed_port}"), &keys, "schedule_send", &json!({}), Duration::from_secs(3), 1024)
            .await
            .unwrap_err();
        assert!(matches!(err, HostError::Down), "{err:?}");
    }
}
