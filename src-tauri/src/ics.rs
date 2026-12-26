//! Calendar invites (iCalendar, RFC 5545): read an invite, build a REPLY.

use serde_json::{json, Value};

/// Unfold continuation lines and return (name-with-params, value) pairs.
fn lines(raw: &str) -> Vec<(String, String)> {
    let mut un: Vec<String> = vec![];
    for l in raw.split('\n') {
        let l = l.trim_end_matches('\r');
        if (l.starts_with(' ') || l.starts_with('\t')) && !un.is_empty() {
            un.last_mut().unwrap().push_str(&l[1..]);
        } else {
            un.push(l.to_string());
        }
    }
    un.into_iter()
        .filter_map(|l| {
            // The value starts at the first ':' that is not inside a quoted parameter.
            let mut q = false;
            for (i, c) in l.char_indices() {
                if c == '"' { q = !q; }
                if c == ':' && !q { return Some((l[..i].to_string(), l[i + 1..].to_string())); }
            }
            None
        })
        .collect()
}

fn unescape(v: &str) -> String {
    v.replace("\\n", "\n").replace("\\N", "\n").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\")
}

/// "20261112T150000Z" or "20261112T150000" (+ TZID) or "20261112" -> (display string, ms since epoch if UTC).
fn when(name: &str, v: &str) -> Value {
    let tz = name.split(';').find_map(|p| p.strip_prefix("TZID=")).unwrap_or("");
    let d = v.trim();
    let date_only = d.len() == 8;
    let ms = if d.ends_with('Z') && d.len() >= 15 {
        let p = |a: usize, b: usize| d[a..b].parse::<i64>().unwrap_or(0);
        let (y, mo, da, h, mi, s) = (p(0, 4), p(4, 6), p(6, 8), p(9, 11), p(11, 13), p(13, 15));
        // days from civil (Howard Hinnant)
        let y2 = if mo <= 2 { y - 1 } else { y };
        let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
        let yoe = y2 - era * 400;
        let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + da - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146097 + doe - 719468;
        Some(((days * 86400) + h * 3600 + mi * 60 + s) * 1000)
    } else {
        None
    };
    json!({ "raw": d, "tz": tz, "dateOnly": date_only, "ms": ms })
}

/// The parts of a METHOD:REQUEST invite the UI shows. Null for anything else.
pub fn parse(raw: &str) -> Value {
    let ls = lines(raw);
    let method = ls.iter().find(|(n, _)| n == "METHOD").map(|(_, v)| v.trim().to_uppercase()).unwrap_or_default();
    let mut in_event = false;
    let mut ev = serde_json::Map::new();
    let mut attendees = vec![];
    for (n, v) in &ls {
        let base = n.split(';').next().unwrap_or("").to_uppercase();
        match base.as_str() {
            "BEGIN" if v.trim() == "VEVENT" => in_event = true,
            "END" if v.trim() == "VEVENT" => break,
            _ if !in_event => {}
            "SUMMARY" => { ev.insert("summary".into(), json!(unescape(v))); }
            "LOCATION" => { ev.insert("location".into(), json!(unescape(v))); }
            "UID" => { ev.insert("uid".into(), json!(v.trim())); }
            "SEQUENCE" => { ev.insert("sequence".into(), json!(v.trim())); }
            "DTSTART" => { ev.insert("start".into(), when(n, v)); ev.insert("dtstartLine".into(), json!(format!("{n}:{v}"))); }
            "DTEND" => { ev.insert("end".into(), when(n, v)); ev.insert("dtendLine".into(), json!(format!("{n}:{v}"))); }
            "ORGANIZER" => {
                let cn = n.split(';').find_map(|p| p.strip_prefix("CN=")).unwrap_or("").trim_matches('"');
                ev.insert("organizer".into(), json!({ "name": cn, "email": v.trim().trim_start_matches("mailto:").trim_start_matches("MAILTO:") }));
                ev.insert("organizerLine".into(), json!(format!("{n}:{v}")));
            }
            "ATTENDEE" => {
                let st = n.split(';').find_map(|p| p.strip_prefix("PARTSTAT=")).unwrap_or("");
                attendees.push(json!({ "email": v.trim().trim_start_matches("mailto:").trim_start_matches("MAILTO:").to_lowercase(), "status": st }));
            }
            _ => {}
        }
    }
    if method != "REQUEST" || !ev.contains_key("uid") {
        return Value::Null;
    }
    ev.insert("method".into(), json!(method));
    ev.insert("attendees".into(), json!(attendees));
    Value::Object(ev)
}

fn fold(line: &str) -> String {
    let mut out = String::new();
    let mut n = 0;
    for c in line.chars() {
        if n + c.len_utf8() > 74 {
            out.push_str("\r\n ");
            n = 1;
        }
        out.push(c);
        n += c.len_utf8();
    }
    out
}

/// METHOD:REPLY for one attendee. `partstat` is ACCEPTED, TENTATIVE or DECLINED.
pub fn reply(inv: &Value, me_name: &str, me_email: &str, partstat: &str, now_utc: &str) -> String {
    let s = |k: &str| inv[k].as_str().unwrap_or("").to_string();
    let cn = if me_name.is_empty() { String::new() } else { format!(";CN=\"{}\"", me_name.replace('"', "")) };
    let mut v = vec![
        "BEGIN:VCALENDAR".to_string(),
        "PRODID:-//Mailview//EN".into(),
        "VERSION:2.0".into(),
        "CALSCALE:GREGORIAN".into(),
        "METHOD:REPLY".into(),
        "BEGIN:VEVENT".into(),
        format!("UID:{}", s("uid")),
        format!("DTSTAMP:{now_utc}"),
    ];
    if !s("sequence").is_empty() { v.push(format!("SEQUENCE:{}", s("sequence"))); }
    for k in ["dtstartLine", "dtendLine", "organizerLine"] {
        if !s(k).is_empty() { v.push(s(k)); }
    }
    v.push(format!("ATTENDEE;PARTSTAT={partstat}{cn}:mailto:{me_email}"));
    if !s("summary").is_empty() { v.push(format!("SUMMARY:{}", s("summary").replace(',', "\\,").replace(';', "\\;").replace('\n', "\\n"))); }
    v.push("END:VEVENT".into());
    v.push("END:VCALENDAR".into());
    v.iter().map(|l| fold(l)).collect::<Vec<_>>().join("\r\n") + "\r\n"
}

#[cfg(test)]
mod tests {
    #[test]
    fn parse_and_reply() {
        let raw = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nDTSTART:20261112T150000Z\r\nDTEND:20261112T153000Z\r\nUID:abc@x\r\nORGANIZER;CN=Pat:mailto:pat@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com\r\nSUMMARY:Plan\\, review\r\nSEQUENCE:0\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let v = super::parse(raw);
        assert_eq!(v["summary"], "Plan, review");
        assert_eq!(v["organizer"]["email"], "pat@example.com");
        assert_eq!(v["start"]["ms"], 1794495600000i64);
        let r = super::reply(&v, "Me", "me@example.com", "ACCEPTED", "20261110T000000Z");
        assert!(r.contains("METHOD:REPLY") && r.contains("PARTSTAT=ACCEPTED") && r.contains("UID:abc@x"));
    }
}
