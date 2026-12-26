//! One-click unsubscribe is a POST to a host chosen by an email, not by the user.
use crate::gmail::Res;
use reqwest::{Client, Url};
use std::net::IpAddr;
use std::time::Duration;

const BLOCKED: &str = "Not a public unsubscribe address.";

pub fn public_url(raw: &str) -> Option<Url> {
    let mut url = Url::parse(raw).ok()?;
    if url.scheme() != "https" || url.port_or_known_default() != Some(443) || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    // URL parsing canonicalizes IDNs and numeric hosts. domain() excludes IP literals.
    let host = url.domain()?.trim_end_matches('.');
    if !host.contains('.') || host.ends_with(".localhost") || host == "ts.net" || host.ends_with(".ts.net")
        || host.split('.').any(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) {
        return None;
    }
    if url.domain()? != host {
        url.set_host(Some(&host.to_owned())).ok()?;
    }
    Some(url)
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, ..] = v.octets();
            !v.is_private() && !v.is_loopback() && !v.is_link_local() && !v.is_documentation()
                && a != 0 && a < 224 && !matches!((a, b), (100, 64..=127) | (198, 18..=19))
                && !matches!(v.octets(), [192, 0, 0, _] | [192, 88, 99, _])
        }
        IpAddr::V6(v) => {
            // Global unicast only. This also excludes mapped IPv4 and both NAT64 prefixes.
            let [a, b, ..] = v.segments();
            (0x2000..=0x3fff).contains(&a) && a != 0x2002 && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
        }
    }
}

fn client() -> reqwest::ClientBuilder {
    Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(15))
}

async fn post(client: crate::Http, url: Url) -> Res<()> {
    let response = client.post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("List-Unsubscribe=One-Click").send().await.map_err(|_| "The unsubscribe site did not answer.")?;
    // Only the status matters. Never collect a response body or follow a redirect.
    if !response.status().is_success() {
        return Err(format!("The unsubscribe site returned {}.", response.status()));
    }
    Ok(())
}

pub async fn one_click(raw: &str) -> Res<()> {
    // Refuse before DNS. Testkit permits only loopback, which public_url also rejects.
    #[cfg(feature = "testkit")]
    if !crate::testkit::loopback(raw) { return Err("Testkit refuses external unsubscribe links.".into()); }
    let url = public_url(raw).ok_or(BLOCKED)?;
    let host = url.domain().ok_or(BLOCKED)?;
    let mut addresses = tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((host, 443)))
        .await.map_err(|_| BLOCKED)?.map_err(|_| BLOCKED)?;
    let first = addresses.next().ok_or(BLOCKED)?;
    if !public_ip(first.ip()) || addresses.any(|a| !public_ip(a.ip())) {
        return Err(BLOCKED.into());
    }
    drop(addresses);
    let client = crate::http(client().https_only(true).resolve(host, first)).map_err(|_| "Could not start unsubscribe.")?;
    post(client, url).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn public_hosts_only() {
        for raw in ["http://example.org/", "https://localhost", "https://a.localhost./", "https://TS.NET/",
            "https://a.TS.net./", "https://127.1", "https://8.8.8.8", "https://[::1]", "https://2130706433",
            "https://a@example.org", "https://example.org:8443"] {
            assert!(public_url(raw).is_none(), "{raw}");
        }
        assert_eq!(public_url("HTTPS://bücher.example.org.:443/a").unwrap().as_str(), "https://xn--bcher-kva.example.org/a");
        for ip in ["0.0.0.0", "127.1.2.3", "10.2.3.4", "172.31.255.255", "192.168.0.1", "169.254.1.2", "100.64.0.0",
            "100.127.255.255", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fdff::1", "fe80::1", "ff02::1",
            "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "64:ff9b:1::1", "2002:7f00:1::1"] {
            assert!(!public_ip(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["100.63.255.255", "100.128.0.0", "2606:4700:4700::1111"] {
            assert!(public_ip(ip.parse().unwrap()), "{ip}");
        }
    }

    #[cfg(feature = "testkit")]
    #[tokio::test]
    async fn testkit_refuses_unsubscribe_before_resolution() {
        assert_eq!(one_click("https://example.org/leave").await.unwrap_err(), "Testkit refuses external unsubscribe links.");
        assert_eq!(one_click("https://127.0.0.1/leave").await.unwrap_err(), BLOCKED);
    }

    #[tokio::test]
    async fn redirect_does_not_connect_to_target() {
        let source = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("http://{}/", source.local_addr().unwrap())).unwrap();
        let redirect = format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{}/\r\nContent-Length: 0\r\n\r\n", target.local_addr().unwrap());
        let serve = async {
            let (mut socket, _) = source.accept().await.unwrap();
            let mut buf = [0; 1024];
            assert!(socket.read(&mut buf).await.unwrap() > 0);
            socket.write_all(redirect.as_bytes()).await.unwrap();
        };
        tokio::select! {
            _ = target.accept() => panic!("followed redirect"),
            result = async { tokio::join!(serve, post(crate::http(client()).unwrap(), url)).1 } => assert!(result.unwrap_err().contains("307")),
        }
    }
}
