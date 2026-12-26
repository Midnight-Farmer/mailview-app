//! Turn Gmail API JSON into what the UI needs.

use crate::gmail::b64url_decode;
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize, Clone, Debug)]
pub struct ThreadRow {
    pub account: String,
    pub id: String,
    pub history_id: String,
    pub subject: String,
    pub from: String,
    pub snippet: String,
    pub date: i64,
    pub count: i64,
    pub labels: Vec<String>,
}

pub fn header<'a>(headers: &'a Value, name: &str) -> &'a str {
    headers
        .as_array()
        .and_then(|a| a.iter().find(|h| h["name"].as_str().map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false)))
        .and_then(|h| h["value"].as_str())
        .unwrap_or("")
}

pub fn short_name(from: &str) -> String {
    if let Some(lt) = from.find('<') {
        let name = from[..lt].trim().trim_matches('"').trim();
        if !name.is_empty() {
            return name.to_string();
        }
        return from[lt + 1..].trim_end_matches('>').to_string();
    }
    from.trim().to_string()
}

pub fn decode_entities(s: &str) -> String {
    let mut out = s.replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ");
    // numeric entities
    while let Some(start) = out.find("&#") {
        let Some(end) = out[start..].find(';') else { break };
        let num = &out[start + 2..start + end];
        match num.parse::<u32>().ok().and_then(char::from_u32) {
            Some(c) => out.replace_range(start..start + end + 1, &c.to_string()),
            None => break,
        }
    }
    out.replace("&amp;", "&")
}

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// From a threads.get?format=metadata response.
pub fn row_from_meta(account: &str, t: &Value) -> Option<ThreadRow> {
    let msgs = t["messages"].as_array()?;
    let first = msgs.first()?;
    let last = msgs.last()?;
    let mut labels: Vec<String> = Vec::new();
    let mut senders: Vec<String> = Vec::new();
    for m in msgs {
        if m["labelIds"].as_array().is_some_and(|ids| ids.iter().any(|id| id == "DRAFT")) {
            if let Some(id) = m["id"].as_str() { labels.push(format!("_DRAFT:{id}")); }
        }
        for l in m["labelIds"].as_array().into_iter().flatten() {
            if let Some(l) = l.as_str() {
                if !labels.iter().any(|x| x == l) {
                    labels.push(l.to_string());
                }
            }
        }
        let s = short_name(header(&m["payload"]["headers"], "From"));
        senders.retain(|x| x != &s);
        senders.push(s);
    }
    // The newest real message is one you sent: the "waiting for a reply" view uses this.
    if let Some(lm) = msgs.iter().rev().find(|m| !m["labelIds"].as_array().map(|l| l.iter().any(|x| x == "DRAFT")).unwrap_or(false)) {
        if lm["labelIds"].as_array().map(|l| l.iter().any(|x| x == "SENT")).unwrap_or(false) {
            labels.push("_LAST_SENT".into());
        }
    }
    // A message with files: multipart/mixed is how mail carries attachments. The list shows a clip.
    if msgs.iter().any(|m| m["payload"]["mimeType"].as_str() == Some("multipart/mixed")) {
        labels.push("_ATT".into());
    }
    // Newest sender's address, and whether that message offered unsubscribe. Sorting reads these.
    // Stored as labels so the cache schema stays as it is.
    let last_headers = &last["payload"]["headers"];
    if let Some((_, email)) = addresses(header(last_headers, "From")).into_iter().next() {
        let email = email.trim().to_lowercase();
        if email.contains('@') {
            labels.push(format!("_FROM:{email}"));
        }
    }
    // Who your newest message went to: Sent and Drafts show this, not your own name.
    let mine = |m: &&Value| m["labelIds"].as_array().is_some_and(|l| l.iter().any(|x| x == "SENT" || x == "DRAFT"));
    if let Some(m) = msgs.iter().rev().find(mine) {
        let to: Vec<String> = addresses(header(&m["payload"]["headers"], "To")).into_iter().take(3)
            .map(|(name, email)| if name.is_empty() { email } else { name }).collect();
        if !to.is_empty() {
            labels.push(format!("_TO:{}", urlencoding::encode(&to.join(", "))));
        }
    }
    if !header(last_headers, "List-Unsubscribe").is_empty() {
        labels.push("_LIST_UNSUB".into());
    }
    let senders: Vec<String> = senders.into_iter().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect();
    let subject = header(&first["payload"]["headers"], "Subject");
    Some(ThreadRow {
        account: account.into(),
        id: t["id"].as_str()?.into(),
        history_id: t["historyId"].as_str().unwrap_or("").into(),
        subject: if subject.is_empty() { "(no subject)".into() } else { subject.into() },
        from: senders.join(", "),
        snippet: decode_entities(last["snippet"].as_str().unwrap_or("")),
        date: last["internalDate"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0),
        count: msgs.len() as i64,
        labels,
    })
}

struct Parts {
    html: String,
    text: String,
    ics: String,
    attachments: Vec<Value>,
    /// Inline images (Content-ID), so a reply or forward can send them with the quoted text.
    inline: Vec<Value>,
}

/// Split an address header into (name, email) pairs.
pub fn addresses(h: &str) -> Vec<(String, String)> {
    let mut out = vec![];
    let (mut cur, mut quoted, mut angle) = (String::new(), false, false);
    let mut push = |raw: &str| {
        let raw = raw.trim();
        if raw.is_empty() { return; }
        if let (Some(a), Some(b)) = (raw.rfind('<'), raw.rfind('>')) {
            if a < b {
                out.push((raw[..a].trim().trim_matches('"').trim().to_string(), raw[a + 1..b].trim().to_string()));
                return;
            }
        }
        out.push((String::new(), raw.trim_matches(|c| c == '<' || c == '>').to_string()));
    };
    for ch in h.chars() {
        match ch {
            '"' => { quoted = !quoted; cur.push(ch) }
            '<' => { angle = true; cur.push(ch) }
            '>' => { angle = false; cur.push(ch) }
            ',' if !quoted && !angle => { push(&cur); cur.clear(); }
            _ => cur.push(ch),
        }
    }
    push(&cur);
    out
}

/// A file name for an inline image that has none: "image.png", "image.jpg", …
fn image_name(mime: &str) -> String {
    let sub = mime.split('/').nth(1).unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let ext = match sub.as_str() {
        "jpeg" | "pjpeg" => "jpg",
        "svg+xml" => "svg",
        s if !s.is_empty() && s.len() <= 8 && s.chars().all(|c| c.is_ascii_alphanumeric()) => s,
        _ => "img",
    };
    format!("image.{ext}")
}

fn walk(part: &Value, acc: &mut Parts) {
    let mime = part["mimeType"].as_str().unwrap_or("");
    let filename = part["filename"].as_str().unwrap_or("");
    let disp = header(&part["headers"], "Content-Disposition");
    let cid = header(&part["headers"], "Content-ID").trim_matches(|c| c == '<' || c == '>').to_string();
    // A picture in the text (multipart/related) often has a Content-ID but no file name.
    // It is still an inline image: keep it, so the viewer can show it and a forward can send it.
    let nameless_cid = filename.is_empty() && !cid.is_empty() && mime.to_ascii_lowercase().starts_with("image/");
    if (!filename.is_empty() || nameless_cid) && part["body"]["attachmentId"].is_string() {
        let inline = nameless_cid || (disp.to_ascii_lowercase().contains("inline") && !cid.is_empty());
        let cid_v = if cid.is_empty() { Value::Null } else { json!(cid) };
        let filename = if filename.is_empty() { image_name(mime) } else { filename.to_string() };
        if !inline {
            acc.attachments.push(json!({
                "id": part["body"]["attachmentId"], "filename": filename, "mimeType": mime, "size": part["body"]["size"], "contentId": cid_v,
            }));
        } else {
            acc.inline.push(json!({ "id": part["body"]["attachmentId"], "filename": filename, "mimeType": mime, "size": part["body"]["size"], "contentId": cid }));
        }
    } else if mime == "text/calendar" && acc.ics.is_empty() {
        if let Some(d) = part["body"]["data"].as_str() {
            acc.ics = String::from_utf8_lossy(&b64url_decode(d)).into_owned();
        }
    } else if mime == "text/html" && acc.html.is_empty() {
        if let Some(d) = part["body"]["data"].as_str() {
            acc.html = String::from_utf8_lossy(&b64url_decode(d)).into_owned();
        }
    } else if mime == "text/plain" && acc.text.is_empty() {
        if let Some(d) = part["body"]["data"].as_str() {
            acc.text = String::from_utf8_lossy(&b64url_decode(d)).into_owned();
        }
    }
    for p in part["parts"].as_array().into_iter().flatten() {
        walk(p, acc);
    }
}

// Only the first result from Gmail counts. Ignore quoted values and comments:
// they can contain text chosen by the author, including semicolons and "pass".
fn from_ok(headers: &Value) -> Option<bool> {
    let headers = headers.as_array()?;
    let named = |h: &Value, name: &str| h["name"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(name));
    let result = headers.iter().filter(|h| named(h, "Authentication-Results")).find_map(|h| {
        let raw = h["value"].as_str()?;
        let (server, results) = raw.split_once(';').unwrap_or((raw, ""));
        server.trim().eq_ignore_ascii_case("mx.google.com").then_some(results)
    })?;
    let mut from = headers.iter().filter(|h| named(h, "From"));
    let raw = from.next().and_then(|h| h["value"].as_str()).unwrap_or("");
    let senders = addresses(raw);
    if from.next().is_some() || senders.len() != 1 || raw.matches('<').count() > 1 { return Some(false); }
    let Some((_, domain)) = senders[0].1.split_once('@') else { return Some(false) };
    if domain.is_empty() || domain.contains('@') { return Some(false); }

    let mut clean = String::with_capacity(result.len());
    let (mut depth, mut quoted, mut escaped) = (0, false, false);
    for c in result.chars() {
        if escaped { escaped = false; continue; }
        match c {
            '\\' if quoted || depth > 0 => escaped = true,
            '"' if depth == 0 => { quoted = !quoted; clean.push(' '); }
            '(' if !quoted => { depth += 1; clean.push(' '); }
            ')' if depth > 0 => depth -= 1,
            _ if depth == 0 && !quoted => clean.push(c.to_ascii_lowercase()),
            _ => {}
        }
    }
    Some(clean.split(';').any(|clause| {
        let mut fields = clause.split_ascii_whitespace();
        match fields.next() {
            Some("dmarc=pass") => true,
            Some("dkim=pass") => fields.any(|field| {
                let signing = field.strip_prefix("header.d=").or_else(|| field.strip_prefix("header.i=")?.rsplit_once('@').map(|(_, d)| d));
                signing.is_some_and(|d| d.eq_ignore_ascii_case(domain))
            }),
            _ => false,
        }
    }))
}

/// From a threads.get?format=full response.
pub fn thread_full(account: &str, t: &Value) -> Value {
    let messages: Vec<Value> = t["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            let h = &m["payload"]["headers"];
            let mut acc = Parts { html: String::new(), text: String::new(), ics: String::new(), attachments: vec![], inline: vec![] };
            walk(&m["payload"], &mut acc);
            let text = if acc.text.trim().is_empty() { crate::mime::html_to_text(&acc.html) } else { acc.text.clone() };
            let invite = if acc.ics.is_empty() { Value::Null } else { crate::ics::parse(&acc.ics) };
            let html = if acc.html.is_empty() {
                format!("<div style=\"white-space:pre-wrap\">{}</div>", escape_html(&acc.text))
            } else {
                acc.html
            };
            let delivered: Vec<&str> = h
                .as_array()
                .into_iter()
                .flatten()
                .filter(|x| x["name"].as_str().map(|n| n.eq_ignore_ascii_case("Delivered-To")).unwrap_or(false))
                .filter_map(|x| x["value"].as_str())
                .collect();
            let mid = header(h, "Message-ID");
            json!({
                "id": m["id"], "labelIds": m["labelIds"],
                "from": header(h, "From"), "to": header(h, "To"), "cc": header(h, "Cc"), "replyTo": header(h, "Reply-To"),
                "deliveredTo": delivered,
                "date": m["internalDate"].as_str().and_then(|d| d.parse::<i64>().ok()).unwrap_or(0),
                "subject": header(h, "Subject"),
                "messageId": if mid.is_empty() { header(h, "Message-Id") } else { mid },
                "references": header(h, "References"),
                "snippet": decode_entities(m["snippet"].as_str().unwrap_or("")),
                "html": html, "text": text, "attachments": acc.attachments, "inline": acc.inline, "invite": invite,
                "listUnsubscribe": header(h, "List-Unsubscribe"), "listUnsubscribePost": header(h, "List-Unsubscribe-Post"),
                "fromOk": from_ok(h),
            })
        })
        .collect();
    json!({ "account": account, "id": t["id"], "historyId": t["historyId"], "messages": messages })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_top_gmail_result_can_authenticate_the_sender() {
        let check = |results: &[&str]| {
            let mut headers = vec![json!({ "name": "From", "value": "List <list@example.org>" })];
            headers.extend(results.iter().map(|s| json!({ "name": "authentication-results", "value": s })));
            thread_full("me@example.org", &json!({ "messages": [{ "payload": { "headers": headers } }] }))
                ["messages"][0].get("fromOk").cloned()
        };
        // Null means that Gmail gave no result. No key at all means an old cached copy.
        assert_eq!(check(&[]), Some(Value::Null));
        assert_eq!(check(&["mx.google.com.test; dmarc=pass"]), Some(Value::Null));
        assert_eq!(check(&["mx.google.com.test; dmarc=pass", "mx.google.com; dmarc=fail", "mx.google.com; dmarc=pass"]), Some(json!(false)));
        for result in ["dmarc=fail", "spf=pass", "dkim=pass header.d=notexample.org", "dkim=pass header.i=@example.org.test",
            "spf=fail (comment; dmarc=pass )", "dkim=fail reason=\"bad; dmarc=pass \"", "dkim=pass; spf=pass header.d=example.org"] {
            assert_eq!(check(&[&format!("mx.google.com; {result}")]), Some(json!(false)), "{result}");
        }
        for result in ["DMARC=Pass (p=REJECT) header.from=example.org", "dkim=pass header.i=list@EXAMPLE.org",
            "dmarc=fail; dkim=pass header.i=@example.org", "dkim=pass\r\n header.d=example.org"] {
            assert_eq!(check(&[&format!("MX.GOOGLE.COM; {result}")]), Some(json!(true)), "{result}");
        }
    }

    fn part(mime: &str, filename: &str, headers: Value, body: Value) -> Value {
        json!({ "mimeType": mime, "filename": filename, "headers": headers, "body": body })
    }

    #[test]
    fn inline_images_with_and_without_a_name() {
        let html = crate::gmail::b64url(b"<p>Hi</p><img src=\"cid:named@x\"><img src=\"cid:noname@x\">");
        let t = json!({ "id": "t1", "messages": [{ "id": "m1", "payload": { "mimeType": "multipart/mixed", "headers": [], "parts": [
            { "mimeType": "multipart/related", "filename": "", "parts": [
                part("text/html", "", json!([]), json!({ "data": html })),
                part("image/png", "logo.png", json!([{ "name": "Content-Disposition", "value": "inline; filename=logo.png" }, { "name": "Content-ID", "value": "<named@x>" }]), json!({ "attachmentId": "a1", "size": 900 })),
                // No file name and no Content-Disposition: still an inline image.
                part("image/jpeg", "", json!([{ "name": "Content-ID", "value": "<noname@x>" }]), json!({ "attachmentId": "a2", "size": 4000 })),
            ] },
            part("image/png", "photo.png", json!([{ "name": "Content-Disposition", "value": "attachment; filename=photo.png" }]), json!({ "attachmentId": "a3", "size": 120000 })),
            // A nameless part that is not an image stays out.
            part("application/octet-stream", "", json!([{ "name": "Content-ID", "value": "<blob@x>" }]), json!({ "attachmentId": "a4", "size": 10 })),
        ] } }] });
        let full = thread_full("me@x.com", &t);
        let m = &full["messages"][0];
        let inline: Vec<(&str, &str, &str)> = m["inline"].as_array().unwrap().iter()
            .map(|a| (a["id"].as_str().unwrap(), a["filename"].as_str().unwrap(), a["contentId"].as_str().unwrap())).collect();
        assert_eq!(inline, vec![("a1", "logo.png", "named@x"), ("a2", "image.jpg", "noname@x")]);
        let files: Vec<&str> = m["attachments"].as_array().unwrap().iter().map(|a| a["filename"].as_str().unwrap()).collect();
        assert_eq!(files, vec!["photo.png"]);
        assert_eq!(m["attachments"][0]["mimeType"], "image/png");
        assert_eq!(m["attachments"][0]["size"], 120000);
    }

    #[test]
    fn image_names() {
        assert_eq!(image_name("image/png"), "image.png");
        assert_eq!(image_name("image/jpeg"), "image.jpg");
        assert_eq!(image_name("image/svg+xml"), "image.svg");
        assert_eq!(image_name("image/png; name=x"), "image.png");
        assert_eq!(image_name("image/../../x"), "image.img");
        assert_eq!(image_name("image"), "image.img");
    }
}
