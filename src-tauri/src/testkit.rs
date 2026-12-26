//! Compiled only with the testkit feature. Validate before even dispatching the CLI.
use crate::gmail::Res;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

struct Fixture {
    home: PathBuf,
    google: String,
    port: u16,
}
static FIXTURE: OnceLock<Fixture> = OnceLock::new();

fn port_number(s: &str) -> Option<u16> {
    if !s.bytes().all(|b| b.is_ascii_digit()) { return None; }
    s.parse().ok().filter(|p| *p != 0)
}

fn google_origin(s: &str) -> bool {
    s.strip_prefix("http://127.0.0.1:").and_then(port_number).is_some()
}

pub fn init() {
    let home = PathBuf::from(std::env::var_os("MAILVIEW_TEST_DIR").unwrap_or_default());
    let google = std::env::var("MAILVIEW_TEST_GOOGLE").unwrap_or_default();
    let port = match std::env::var_os("MAILVIEW_TEST_PORT") {
        None => Some(crate::remote::PORT),
        Some(s) => s.to_str().and_then(port_number),
    };
    if !home.is_absolute() || !home.join("mailview-test").is_file() || !google_origin(&google) || port.is_none() {
        eprintln!("Testkit requires an absolute MAILVIEW_TEST_DIR containing mailview-test, MAILVIEW_TEST_GOOGLE=http://127.0.0.1:<port> and a valid optional MAILVIEW_TEST_PORT.");
        std::process::exit(3);
    }
    // Before threads start, isolate helpers that consult HOME or XDG themselves.
    std::env::set_var("HOME", &home);
    std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
    std::env::set_var("XDG_DATA_HOME", home.join("data"));
    std::env::set_var("XDG_CACHE_HOME", home.join(".cache"));
    std::env::set_var("TMPDIR", &home);
    std::env::remove_var("MAILVIEW_CLIENT_ID");
    FIXTURE.set(Fixture { home, google, port: port.unwrap() }).unwrap_or_else(|_| unreachable!());
}

pub fn home() -> PathBuf {
    // Unit tests use the Rust test harness, not main(). Never fall back to the user's home.
    #[cfg(test)]
    if FIXTURE.get().is_none() {
        return std::env::temp_dir().join(format!("mailview-unit-{}", std::process::id()));
    }
    fixture().home.clone()
}

fn fixture() -> &'static Fixture {
    FIXTURE.get().expect("testkit not initialized")
}

pub fn port() -> u16 { fixture().port }

// Absolute paths supplied by a draft or a people-notes setting are not home lookups.
pub fn local_file(path: impl AsRef<Path>) -> Res<()> {
    // Existing unit tests create their own uploads with temp_dir(), without starting the app.
    #[cfg(test)]
    let root = &std::env::temp_dir();
    #[cfg(not(test))]
    let root = &fixture().home;
    let path = path.as_ref();
    if path.starts_with(root) && !path.components().any(|c| c == std::path::Component::ParentDir) {
        if let (Ok(p), Ok(dir)) = (path.canonicalize(), root.canonicalize()) {
            if p.starts_with(dir) { return Ok(()); }
        }
    }
    Err("Testkit only reads files inside its test folder.".into())
}

pub fn clock_offset() -> i64 {
    let Some(f) = FIXTURE.get() else { return 0 };
    std::fs::read_to_string(f.home.join("clock-offset-ms")).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0)
}

pub fn send_elapsed() -> i64 {
    let Some(f) = FIXTURE.get() else { return 0 };
    std::fs::read_to_string(f.home.join("send-elapsed-ms")).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0)
}

static SECRETS: Mutex<()> = Mutex::new(());
fn secrets(path: &Path) -> Res<HashMap<String, String>> {
    match std::fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(e) => Err(e.to_string()),
    }
}

pub fn kc_get(service: &str, account: &str) -> Option<String> {
    let _guard = SECRETS.lock().unwrap();
    secrets(&home().join("secrets.json")).ok()?.remove(&format!("{service}/{account}"))
}

fn update_secret(service: &str, account: &str, value: Option<&str>) -> Res<()> {
    let _guard = SECRETS.lock().unwrap();
    let path = home().join("secrets.json");
    let mut map = secrets(&path)?;
    let key = format!("{service}/{account}");
    if let Some(v) = value { map.insert(key, v.to_owned()); } else { map.remove(&key); }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(&map).unwrap()).and_then(|_| std::fs::rename(tmp, path)).map_err(|e| e.to_string())
}

pub fn kc_set(service: &str, account: &str, value: &str) -> Res<()> {
    update_secret(service, account, Some(value))
}
pub fn kc_del(service: &str, account: &str) {
    let _ = update_secret(service, account, None);
}

// No raw client escapes this module. Check the final destination, including for
// one-click unsubscribe and linked hosts, and never follow redirects or proxies.
pub struct Http(reqwest::Client);

pub fn http(builder: reqwest::ClientBuilder) -> reqwest::Result<Http> {
    builder.no_proxy().redirect(reqwest::redirect::Policy::none()).build().map(Http)
}

pub fn loopback(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| u.host_str() == Some("127.0.0.1"))
}

fn destination(url: &str, google: Option<&str>) -> Option<reqwest::Url> {
    let mut url = reqwest::Url::parse(url).ok()?;
    if url.scheme() == "https" && url.host_str() != Some("127.0.0.1") {
        let google = google?;
        let prefix = match url.host_str()? {
            "gmail.googleapis.com" | "oauth2.googleapis.com" | "www.googleapis.com" => "",
            "chat.googleapis.com" => "/chat",
            "people.googleapis.com" => "/people",
            "slack.com" => "/slack",
            _ => return None,
        };
        let query = url.query();
        let mut local = reqwest::Url::parse(&format!("{google}{prefix}{}", url.path())).ok()?;
        local.set_query(query);
        url = local;
    }
    (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("127.0.0.1")).then_some(url)
}

impl Http {
    pub fn request(&self, method: reqwest::Method, url: impl AsRef<str>) -> reqwest::RequestBuilder {
        let google = FIXTURE.get().map(|f| f.google.as_str());
        match destination(url.as_ref(), google) {
            Some(local) => self.0.request(method, local),
            // An invalid URL makes send() return a builder error without trying a connection.
            None => self.0.request(method, ""),
        }
    }
    pub fn get(&self, url: impl AsRef<str>) -> reqwest::RequestBuilder {
        self.request(reqwest::Method::GET, url)
    }
    pub fn post(&self, url: impl AsRef<str>) -> reqwest::RequestBuilder {
        self.request(reqwest::Method::POST, url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_literal_loopback_origins() {
        for bad in ["http://localhost:80", "http://127.0.0.1:0", "http://127.0.0.1:80@other.test", "http://127.0.0.1:1234/path", "http://127.0.0.1:65536"] {
            assert!(!google_origin(bad));
        }
        assert!(google_origin("http://127.0.0.1:8000"));
    }

    #[test]
    fn api_requests_stay_local_and_keep_the_query() {
        let g = Some("http://127.0.0.1:8123");
        let u = destination("https://chat.googleapis.com/v1/spaces?pageToken=a%2Fb", g).unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:8123/chat/v1/spaces?pageToken=a%2Fb");
        for bad in ["https://example.org/unsubscribe", "https://gmail.googleapis.com.example.org/", "http://127.0.0.1@example.org/", "http://[::1]/"] {
            assert!(destination(bad, g).is_none());
        }
    }
}
