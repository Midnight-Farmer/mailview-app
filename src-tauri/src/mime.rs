//! Build an RFC 5322 message for messages.send.

use crate::mail::decode_entities;
use base64::Engine;
use rand::Rng;

pub struct Attachment {
    pub filename: String,
    pub mime_type: String,
    pub data: Vec<u8>,
    /// Set for an inline image the HTML shows with `cid:` (sent in multipart/related).
    pub content_id: Option<String>,
}

pub struct Outgoing<'a> {
    pub from: String,
    pub to: &'a str,
    pub cc: &'a str,
    pub bcc: &'a str,
    pub subject: &'a str,
    pub html: &'a str,
    pub in_reply_to: &'a str,
    pub references: &'a str,
    pub attachments: Vec<Attachment>,
    /// An iCalendar REPLY to send as text/calendar (RSVP).
    pub calendar: Option<String>,
}

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}
fn wrap76(s: String) -> String {
    s.as_bytes().chunks(76).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>().join("\r\n")
}
pub fn enc_word(s: &str) -> String {
    if s.bytes().all(|b| (0x20..0x7f).contains(&b)) { s.to_string() } else { format!("=?UTF-8?B?{}?=", b64(s.as_bytes())) }
}
/// One header line. A line break in a value would start a new header, such as a hidden Bcc.
fn one_line(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
}
pub fn from_header(name: &str, addr: &str) -> String {
    if name.is_empty() {
        return addr.to_string();
    }
    let n = if name.contains(',') || name.contains('"') { format!("\"{}\"", name.replace('"', "")) } else { name.to_string() };
    format!("{} <{}>", enc_word(&n), addr)
}

pub fn html_to_text(html: &str) -> String {
    let mut s = html.to_string();
    // drop <style>…</style>
    while let (Some(a), Some(b)) = (s.to_ascii_lowercase().find("<style"), s.to_ascii_lowercase().find("</style>")) {
        if b < a { break; }
        s.replace_range(a..b + 8, "");
    }
    let mut out = String::with_capacity(s.len());
    let mut tag = String::new();
    let mut in_tag = false;
    for ch in s.chars() {
        match (in_tag, ch) {
            (false, '<') => { in_tag = true; tag.clear(); }
            (true, '>') => {
                in_tag = false;
                let t = tag.to_lowercase();
                if t.starts_with("br") || t.starts_with("/p") || t.starts_with("/div") || t.starts_with("/tr") || t.starts_with("/li") || t.starts_with("/blockquote") {
                    out.push('\n');
                }
            }
            (true, c) => tag.push(c),
            (false, c) => out.push(c),
        }
    }
    let text = decode_entities(&out);
    let mut cleaned = String::new();
    let mut blank = 0;
    for line in text.lines() {
        if line.trim().is_empty() { blank += 1; if blank > 1 { continue; } } else { blank = 0; }
        cleaned.push_str(line.trim_end());
        cleaned.push('\n');
    }
    cleaned.trim().to_string()
}

fn boundary(p: &str) -> String {
    let n: u128 = rand::thread_rng().gen();
    format!("{p}_{n:032x}")
}

pub fn build(m: &Outgoing) -> String {
    let alt = boundary("alt");
    let mixed = boundary("mix");
    let mut head = vec![format!("From: {}", m.from), format!("To: {}", m.to)];
    if !m.cc.trim().is_empty() { head.push(format!("Cc: {}", m.cc)); }
    if !m.bcc.trim().is_empty() { head.push(format!("Bcc: {}", m.bcc)); }
    head.push(format!("Subject: {}", enc_word(m.subject)));
    if !m.in_reply_to.is_empty() { head.push(format!("In-Reply-To: {}", m.in_reply_to)); }
    if !m.references.is_empty() { head.push(format!("References: {}", m.references)); }
    head.push("MIME-Version: 1.0".into());
    let mut head: Vec<String> = head.iter().map(|h| one_line(h)).collect();
    let alt_part = [
        format!("--{alt}"), "Content-Type: text/plain; charset=UTF-8".into(), "Content-Transfer-Encoding: base64".into(), String::new(),
        wrap76(b64(html_to_text(m.html).as_bytes())),
        format!("--{alt}"), "Content-Type: text/html; charset=UTF-8".into(), "Content-Transfer-Encoding: base64".into(), String::new(),
        wrap76(b64(m.html.as_bytes())),
    ];
    let mut alt_part = alt_part.to_vec();
    if let Some(ics) = &m.calendar {
        alt_part.extend([
            format!("--{alt}"), "Content-Type: text/calendar; charset=UTF-8; method=REPLY".into(), "Content-Transfer-Encoding: base64".into(), String::new(),
            wrap76(b64(ics.as_bytes())),
        ]);
    }
    alt_part.extend([format!("--{alt}--"), String::new()]);
    let alt_part = alt_part.join("\r\n");
    // Inline images go with the text in multipart/related; other files in multipart/mixed.
    let (inline, files): (Vec<&Attachment>, Vec<&Attachment>) = m.attachments.iter().partition(|a| a.content_id.is_some());
    let (main_type, main_part) = if inline.is_empty() {
        (format!("multipart/alternative; boundary=\"{alt}\""), alt_part)
    } else {
        let rel = boundary("rel");
        let mut p = vec![format!("--{rel}"), format!("Content-Type: multipart/alternative; boundary=\"{alt}\""), String::new(), alt_part];
        for a in &inline {
            let name = enc_word(&a.filename.replace('"', ""));
            let cid = a.content_id.as_deref().unwrap_or("").trim_matches(|c| c == '<' || c == '>').replace(['\r', '\n'], "");
            p.push(format!("--{rel}"));
            p.push(format!("Content-Type: {}; name=\"{name}\"", if a.mime_type.is_empty() { "application/octet-stream".into() } else { one_line(&a.mime_type) }));
            p.push(format!("Content-Disposition: inline; filename=\"{name}\""));
            p.push(format!("Content-ID: <{cid}>"));
            p.push("Content-Transfer-Encoding: base64".into());
            p.push(String::new());
            p.push(wrap76(b64(&a.data)));
        }
        p.push(format!("--{rel}--"));
        p.push(String::new());
        (format!("multipart/related; boundary=\"{rel}\""), p.join("\r\n"))
    };
    if files.is_empty() {
        head.push(format!("Content-Type: {main_type}"));
        return format!("{}\r\n\r\n{}", head.join("\r\n"), main_part);
    }
    head.push(format!("Content-Type: multipart/mixed; boundary=\"{mixed}\""));
    let mut body = vec![format!("--{mixed}"), format!("Content-Type: {main_type}"), String::new(), main_part];
    for a in &files {
        let name = enc_word(&a.filename.replace('"', ""));
        body.push(format!("--{mixed}"));
        body.push(format!("Content-Type: {}; name=\"{name}\"", if a.mime_type.is_empty() { "application/octet-stream".into() } else { one_line(&a.mime_type) }));
        body.push(format!("Content-Disposition: attachment; filename=\"{name}\""));
        body.push("Content-Transfer-Encoding: base64".into());
        body.push(String::new());
        body.push(wrap76(b64(&a.data)));
    }
    body.push(format!("--{mixed}--"));
    body.push(String::new());
    format!("{}\r\n\r\n{}", head.join("\r\n"), body.join("\r\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_line_break_cannot_add_a_header_or_a_part() {
        let evil = "a@example.com\r\nBcc: hidden@example.com";
        let s = build(&Outgoing {
            from: from_header("Me", "me@example.com"), to: evil, cc: evil, bcc: evil, subject: "Hi\r\nBcc: hidden@example.com", html: "<p>Hi</p>",
            in_reply_to: "<x@y>\nBcc: hidden@example.com", references: "<w@y>\r\n <x@y>",
            attachments: vec![Attachment { filename: "a\r\nX-Bad: 1".into(), mime_type: "text/plain\r\nX-Bad: 1".into(), data: b"hi".to_vec(), content_id: None }],
            calendar: None,
        });
        assert_eq!(s.lines().filter(|l| l.starts_with("Bcc:")).count(), 1);
        assert!(!s.lines().any(|l| l.starts_with("X-Bad")));
        assert!(s.contains("References: <w@y>   <x@y>\r\n"));
    }
    #[test]
    fn builds_reply_with_attachment() {
        let m = Outgoing {
            from: from_header("Test Person", "a@example.com"), to: "b@example.com", cc: "", bcc: "",
            subject: "Re: Tëst", html: "<div>Hi<br>there</div><style>x{}</style>", in_reply_to: "<x@y>", references: "<w@y> <x@y>",
            attachments: vec![Attachment { filename: "a.txt".into(), mime_type: "text/plain".into(), data: b"hello".to_vec(), content_id: None }],
            calendar: None,
        };
        let s = build(&m);
        assert!(s.contains("Subject: =?UTF-8?B?"));
        assert!(s.contains("In-Reply-To: <x@y>"));
        assert!(s.contains("multipart/mixed"));
        assert!(s.contains("filename=\"a.txt\""));
        assert_eq!(html_to_text("<div>Hi<br>there</div><style>x{}</style>"), "Hi\nthere");
    }

    #[test]
    fn inline_image_goes_in_related_with_files_in_mixed() {
        let m = Outgoing {
            from: "a@example.com".into(), to: "b@example.com", cc: "", bcc: "", subject: "Fwd: pic",
            html: "<div>See</div><img src=\"cid:ii_1\">", in_reply_to: "", references: "",
            attachments: vec![
                Attachment { filename: "image.png".into(), mime_type: "image/png".into(), data: vec![1, 2], content_id: Some("<ii_1>".into()) },
                Attachment { filename: "a.pdf".into(), mime_type: "application/pdf".into(), data: vec![3], content_id: None },
            ],
            calendar: None,
        };
        let s = build(&m);
        let (rel, mix) = (s.find("multipart/related").unwrap(), s.find("multipart/mixed").unwrap());
        assert!(mix < rel, "mixed is the outer part");
        assert!(s.contains("Content-ID: <ii_1>") && s.contains("Content-Disposition: inline; filename=\"image.png\""));
        assert!(s.contains("Content-Disposition: attachment; filename=\"a.pdf\""));
        let only_inline = build(&Outgoing { attachments: vec![Attachment { filename: "i.png".into(), mime_type: "image/png".into(), data: vec![1], content_id: Some("x".into()) }], ..m });
        assert!(only_inline.contains("Content-Type: multipart/related") && !only_inline.contains("multipart/mixed"));
    }
}
