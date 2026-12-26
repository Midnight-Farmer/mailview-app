//! Google Calendar: answer invites in the calendar, make events with Google Meet,
//! read the agenda, and find clashes. Needs the calendar.events scope; an account
//! without it keeps working for mail, and calendar calls return an error that
//! starts with `calendar-off:` so the UI can ask for a new sign-in.

use crate::gmail::{Res, CAL_SCOPE};
use crate::{accounts, known, App};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const CAL: &str = "https://www.googleapis.com/calendar/v3";
/// Start of every error that means "this account has no calendar access yet".
pub const OFF: &str = "calendar-off";

// ---------------- pure helpers (unit-tested) ----------------

/// True when the granted scopes allow writing events.
pub fn scope_ok(scopes: &str) -> bool {
    scopes.split_whitespace().any(|s| s == CAL_SCOPE || s == "https://www.googleapis.com/auth/calendar")
}

/// The Google Cloud project number is the first part of a Desktop client id.
pub fn project_number(client_id: &str) -> String {
    client_id.split('-').next().unwrap_or("").to_string()
}

pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// ms since epoch -> "2026-11-12T15:00:00Z".
pub fn iso_utc(ms: i64) -> String {
    let s = ms.div_euclid(1000);
    let (y, m, d) = civil_from_days(s.div_euclid(86400));
    let t = s.rem_euclid(86400);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", t / 3600, t % 3600 / 60, t % 60)
}

/// "2026-11-12T08:00:00-07:00", "...Z" or with fractions -> ms. None for a bare date.
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.len() < 19 || s.as_bytes().get(10).map(|b| *b != b'T' && *b != b't').unwrap_or(true) {
        return None;
    }
    let n = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let mut rest = &s[19..];
    let mut frac_ms = 0;
    if let Some(r) = rest.strip_prefix('.') {
        let digits: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
        frac_ms = format!("{:0<3}", &digits[..digits.len().min(3)]).parse::<i64>().unwrap_or(0);
        rest = &r[digits.len()..];
    }
    let offset = match rest {
        "Z" | "z" | "" => 0,
        z => {
            let sign = if z.starts_with('-') { -1 } else { 1 };
            let p: Vec<i64> = z[1..].split(':').filter_map(|x| x.parse().ok()).collect();
            sign * (p.first().copied().unwrap_or(0) * 3600 + p.get(1).copied().unwrap_or(0) * 60)
        }
    };
    Some((days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se - offset) * 1000 + frac_ms)
}

/// "2026-11-12" + n days.
pub fn add_days(date: &str, n: i64) -> Option<String> {
    let p: Vec<i64> = date.split('-').filter_map(|x| x.parse().ok()).collect();
    if p.len() != 3 {
        return None;
    }
    let (y, m, d) = civil_from_days(days_from_civil(p[0], p[1], p[2]) + n);
    Some(format!("{y:04}-{m:02}-{d:02}"))
}

/// My attendee entry: the one Google marks `self`, else one of my addresses.
fn my_attendee<'a>(ev: &'a Value, mine: &[String]) -> Option<&'a Value> {
    let list = ev["attendees"].as_array()?;
    list.iter()
        .find(|a| a["self"].as_bool() == Some(true))
        .or_else(|| list.iter().find(|a| mine.iter().any(|m| a["email"].as_str().map(|e| e.eq_ignore_ascii_case(m)).unwrap_or(false))))
}

/// A Calendar API event in the shape the UI and MCP use.
pub fn normalize(account: &str, ev: &Value, with_text: bool) -> Value {
    let me = my_attendee(ev, &[]);
    let my = me.and_then(|a| a["responseStatus"].as_str()).unwrap_or(if ev["organizer"]["self"].as_bool() == Some(true) { "organizer" } else { "" });
    let meet = ev["hangoutLink"].as_str().map(String::from).or_else(|| {
        ev["conferenceData"]["entryPoints"].as_array()?.iter().find(|e| e["entryPointType"] == "video").and_then(|e| e["uri"].as_str().map(String::from))
    });
    let all_day = ev["start"]["date"].is_string();
    let mut out = json!({
        "account": account,
        "id": ev["id"],
        "iCalUID": ev["iCalUID"],
        "summary": ev["summary"].as_str().unwrap_or("(No title)"),
        "allDay": all_day,
        "start": ev["start"]["dateTime"].as_str().and_then(parse_rfc3339),
        "end": ev["end"]["dateTime"].as_str().and_then(parse_rfc3339),
        "startDate": ev["start"]["date"],
        "endDate": ev["end"]["date"],
        "location": ev["location"].as_str().unwrap_or(""),
        "meet": meet,
        "htmlLink": ev["htmlLink"],
        "status": ev["status"].as_str().unwrap_or("confirmed"),
        "myResponse": my,
        "organizer": ev["organizer"]["email"],
        "organizerSelf": ev["organizer"]["self"].as_bool().unwrap_or(false),
        "attendees": ev["attendees"].as_array().map(|l| l.len()).unwrap_or(0),
        "busy": ev["transparency"].as_str() != Some("transparent"),
        "guestsCanModify": ev["guestsCanModify"].as_bool().unwrap_or(false),
        "canEdit": can_edit(ev),
        "recurring": ev["recurringEventId"].is_string(),
    });
    if with_text {
        let mut d = ev["description"].as_str().unwrap_or("").to_string();
        if d.len() > 2000 {
            let mut cut = 2000;
            while !d.is_char_boundary(cut) { cut -= 1; }
            d.truncate(cut);
            d.push_str(" [...]");
        }
        out["descriptionCut"] = json!(d.ends_with(" [...]") && ev["description"].as_str().map(|x| x.len() > 2000).unwrap_or(false));
        out["description"] = json!(d);
        out["guests"] = json!(ev["attendees"].as_array().into_iter().flatten().map(|a| json!({
            "email": a["email"], "name": a["displayName"], "response": a["responseStatus"],
            "self": a["self"].as_bool().unwrap_or(false), "organizer": a["organizer"].as_bool().unwrap_or(false), "resource": a["resource"].as_bool().unwrap_or(false),
        })).collect::<Vec<_>>());
    }
    out
}

/// Timed events that overlap [start, end), that I did not decline and that block time.
pub fn clashes(events: &[Value], start: i64, end: i64, skip_uid: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|e| !e["allDay"].as_bool().unwrap_or(false))
        .filter(|e| e["status"] != "cancelled" && e["myResponse"] != "declined" && e["busy"].as_bool().unwrap_or(true))
        .filter(|e| skip_uid.is_empty() || e["iCalUID"].as_str() != Some(skip_uid))
        .filter(|e| match (e["start"].as_i64(), e["end"].as_i64()) {
            (Some(s), Some(en)) => s < end && en > start,
            _ => false,
        })
        .cloned()
        .collect()
}

/// The attendee list with my answer changed. None if I am not on the list.
pub fn rsvp_attendees(ev: &Value, mine: &[String], status: &str) -> Option<Value> {
    let me = my_attendee(ev, mine)?.clone();
    let list: Vec<Value> = ev["attendees"]
        .as_array()?
        .iter()
        .map(|a| if *a == me { let mut b = a.clone(); b["responseStatus"] = json!(status); b } else { a.clone() })
        .collect();
    Some(Value::Array(list))
}

/// Yes / maybe / no -> Calendar responseStatus.
pub fn response_status(answer: &str) -> Option<&'static str> {
    match answer {
        "yes" => Some("accepted"),
        "maybe" => Some("tentative"),
        "no" => Some("declined"),
        _ => None,
    }
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct EventReq {
    pub account: String,
    pub summary: String,
    /// Start (ms since epoch) for a timed event.
    pub start_ms: i64,
    pub minutes: i64,
    /// All-day: first day "YYYY-MM-DD" and the number of days.
    pub all_day: bool,
    pub start_date: String,
    pub days: i64,
    /// "Ann <ann@example.com>, bob@example.com"
    pub guests: String,
    pub description: String,
    pub location: String,
    pub meet: bool,
    /// IANA zone of the computer, for example "America/Denver".
    pub time_zone: String,
}

/// The events.insert body. `request_id` makes the Meet request idempotent.
pub fn event_body(r: &EventReq, request_id: &str) -> Res<Value> {
    let summary = r.summary.trim();
    if summary.is_empty() {
        return Err("Give the event a title.".into());
    }
    let (start, end) = if r.all_day {
        let days = r.days.max(1);
        let end = add_days(&r.start_date, days).ok_or("Give a start date (YYYY-MM-DD).")?;
        (json!({ "date": r.start_date }), json!({ "date": end }))
    } else {
        if r.start_ms <= 0 {
            return Err("Give a start time.".into());
        }
        if !(5..=60 * 24 * 14).contains(&r.minutes) {
            return Err("The length must be 5 minutes to 14 days.".into());
        }
        let tz = |ms: i64| if r.time_zone.is_empty() { json!({ "dateTime": iso_utc(ms) }) } else { json!({ "dateTime": iso_utc(ms), "timeZone": r.time_zone }) };
        (tz(r.start_ms), tz(r.start_ms + r.minutes * 60_000))
    };
    let mut seen = std::collections::HashSet::new();
    let attendees: Vec<Value> = crate::mail::addresses(&r.guests)
        .into_iter()
        .filter(|(_, e)| e.contains('@') && seen.insert(e.to_lowercase()))
        .map(|(n, e)| if n.is_empty() { json!({ "email": e }) } else { json!({ "email": e, "displayName": n }) })
        .collect();
    let mut body = json!({ "summary": summary, "start": start, "end": end });
    if !attendees.is_empty() { body["attendees"] = json!(attendees); }
    if !r.description.trim().is_empty() { body["description"] = json!(r.description.trim()); }
    if !r.location.trim().is_empty() { body["location"] = json!(r.location.trim()); }
    if r.meet {
        body["conferenceData"] = json!({ "createRequest": { "requestId": request_id, "conferenceSolutionKey": { "type": "hangoutsMeet" } } });
    }
    Ok(body)
}

/// May I change this event? I organize it, or the organizer lets guests change it.
/// Birthdays and events Gmail made from mail cannot be changed this way.
pub fn can_edit(ev: &Value) -> bool {
    if matches!(ev["eventType"].as_str(), Some("birthday" | "fromGmail")) || ev["locked"].as_bool() == Some(true) {
        return false;
    }
    ev["organizer"]["self"].as_bool() == Some(true) || ev["guestsCanModify"].as_bool() == Some(true)
}

/// The button the user clicked -> Calendar `sendUpdates`. There is no default: a request
/// without a clear choice is refused, so guests are never told (or not told) by accident.
pub fn send_updates(choice: &str) -> Res<&'static str> {
    match choice {
        "all" => Ok("all"),
        "none" => Ok("none"),
        _ => Err("Pick one: notify the guests, or do not notify them.".into()),
    }
}

/// New times for an edited event.
#[derive(Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct EventTime {
    pub all_day: bool,
    pub start_ms: i64,
    pub minutes: i64,
    pub start_date: String,
    pub days: i64,
    /// The event was all-day before this change (switching clears the other kind of time).
    pub was_all_day: bool,
    pub time_zone: String,
}

/// An edit from the UI. Only the fields that changed are set; `None` keeps what is there.
#[derive(Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateReq {
    pub account: String,
    pub id: String,
    /// "all" or "none", from the button the user clicked. Required.
    pub send_updates: String,
    pub summary: Option<String>,
    pub location: Option<String>,
    pub description: Option<String>,
    /// The whole guest list (other people), as typed in the form.
    pub guests: Option<String>,
    pub time: Option<EventTime>,
}

/// The events.patch body for an edit. `current` is the event as Google has it now, so
/// guests who stay keep their answers, and I, the organizer and any rooms stay on the list
/// (a guest who may modify cannot drop the organizer).
pub fn update_body(r: &UpdateReq, current: &Value) -> Res<Value> {
    let mut body = json!({});
    if let Some(s) = &r.summary {
        let s = s.trim();
        if s.is_empty() {
            return Err("Give the event a title.".into());
        }
        body["summary"] = json!(s);
    }
    if let Some(l) = &r.location { body["location"] = json!(l.trim()); }
    if let Some(d) = &r.description { body["description"] = json!(d.trim()); }
    if let Some(t) = &r.time {
        if t.all_day {
            let end = add_days(&t.start_date, t.days.max(1)).ok_or("Give a start date (YYYY-MM-DD).")?;
            let (mut s, mut e) = (json!({ "date": t.start_date }), json!({ "date": end }));
            if !t.was_all_day {
                for v in [&mut s, &mut e] { v["dateTime"] = Value::Null; v["timeZone"] = Value::Null; }
            }
            body["start"] = s;
            body["end"] = e;
        } else {
            if t.start_ms <= 0 {
                return Err("Give a start time.".into());
            }
            if !(5..=60 * 24 * 14).contains(&t.minutes) {
                return Err("The length must be 5 minutes to 14 days.".into());
            }
            let at = |ms: i64| {
                let mut v = json!({ "dateTime": iso_utc(ms) });
                if !t.time_zone.is_empty() { v["timeZone"] = json!(t.time_zone); }
                if t.was_all_day { v["date"] = Value::Null; }
                v
            };
            body["start"] = at(t.start_ms);
            body["end"] = at(t.start_ms + t.minutes * 60_000);
        }
    }
    if let Some(g) = &r.guests {
        let old: Vec<Value> = current["attendees"].as_array().cloned().unwrap_or_default();
        let same = |a: &Value, e: &str| a["email"].as_str().map(|x| x.eq_ignore_ascii_case(e)).unwrap_or(false);
        // I, the organizer and rooms are not in the form: keep them.
        let fixed = |a: &&Value| ["self", "organizer", "resource"].iter().any(|k| a[*k].as_bool() == Some(true));
        let mut list: Vec<Value> = old.iter().filter(fixed).cloned().collect();
        let mut seen: std::collections::HashSet<String> = list.iter().filter_map(|a| a["email"].as_str().map(|e| e.to_lowercase())).collect();
        for (n, e) in crate::mail::addresses(g) {
            if !e.contains('@') || !seen.insert(e.to_lowercase()) { continue; }
            list.push(match old.iter().find(|a| same(a, &e)) {
                Some(a) => a.clone(),
                None if n.is_empty() => json!({ "email": e }),
                None => json!({ "email": e, "displayName": n }),
            });
        }
        body["attendees"] = json!(list);
    }
    if body.as_object().map(|m| m.is_empty()).unwrap_or(true) {
        return Err("Nothing changed.".into());
    }
    Ok(body)
}

/// Turn a Calendar API error into words the UI can act on.
pub fn api_error(email: &str, status: u16, j: &Value, client_id: &str) -> String {
    let msg = j["error"]["message"].as_str().unwrap_or("").to_string();
    let reasons = j.to_string();
    if status == 403 && (reasons.contains("insufficientPermissions") || reasons.contains("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || msg.contains("insufficient authentication scopes")) {
        return format!("{OFF}:{email}: Calendar is off for this account. Sign in again and allow calendar access.");
    }
    if reasons.contains("accessNotConfigured") || reasons.contains("SERVICE_DISABLED") || msg.contains("has not been used in project") {
        let p = project_number(client_id);
        return format!("The Google Calendar API is off in Google Cloud project {p}. Turn it on at https://console.cloud.google.com/apis/library/calendar-json.googleapis.com?project={p}, wait 2 minutes, then try again.");
    }
    format!("Calendar ({email}): {status} {msg}")
}

// ---------------- API calls ----------------

async fn call(app: &App, email: &str, method: reqwest::Method, path: &str, body: Option<&Value>) -> Res<Value> {
    let mut wait = 1;
    for attempt in 0..3 {
        let tok = app.gmail.token(email).await?;
        let mut rb = app.gmail.http.request(method.clone(), format!("{CAL}{path}")).bearer_auth(tok);
        if let Some(b) = body {
            rb = rb.json(b);
        }
        let r = match rb.send().await {
            Ok(r) => r,
            Err(_) if attempt < 2 => { tokio::time::sleep(Duration::from_secs(wait)).await; wait *= 2; continue; }
            Err(e) => return Err(format!("Network: {e}")),
        };
        let status = r.status().as_u16();
        if std::env::var_os("MAILVIEW_DEBUG").is_some() {
            eprintln!("calendar {} {} -> {}", method, path.split('?').next().unwrap_or(""), status);
        }
        if status == 401 && attempt == 0 {
            app.gmail.forget(email);
            continue;
        }
        if (status == 429 || status >= 500) && attempt < 2 {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            wait *= 2;
            continue;
        }
        if status == 204 {
            return Ok(Value::Null);
        }
        let j: Value = r.json().await.unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            return Err(api_error(email, status, &j, &app.gmail.client().id));
        }
        return Ok(j);
    }
    Err("Google Calendar did not answer".into())
}

/// True when this account signed in with calendar access. Gets a token first,
/// because Google tells the granted scopes only in a token answer.
pub async fn has_calendar(app: &App, email: &str) -> bool {
    if app.gmail.scopes(email).is_none() {
        app.gmail.forget(email);
        let _ = app.gmail.token(email).await;
    }
    app.gmail.scopes(email).map(|s| scope_ok(&s)).unwrap_or(false)
}

/// Calendar access per account, for the UI.
pub async fn status(app: &App) -> Vec<Value> {
    let mut out = vec![];
    for a in accounts() {
        out.push(json!({ "email": a.email, "calendar": has_calendar(app, &a.email).await }));
    }
    out
}

async fn list_one(app: &App, account: &str, from: i64, to: i64, with_text: bool) -> Res<Vec<Value>> {
    let mut out = vec![];
    let mut token = String::new();
    for _ in 0..4 {
        let mut p = format!(
            "/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=250&timeMin={}&timeMax={}",
            urlencoding::encode(&iso_utc(from)),
            urlencoding::encode(&iso_utc(to))
        );
        if !token.is_empty() {
            p.push_str(&format!("&pageToken={}", urlencoding::encode(&token)));
        }
        let j = call(app, account, reqwest::Method::GET, &p, None).await?;
        out.extend(j["items"].as_array().into_iter().flatten().filter(|e| e["status"] != "cancelled").map(|e| normalize(account, e, with_text)));
        match j["nextPageToken"].as_str() {
            Some(t) => token = t.into(),
            None => break,
        }
    }
    Ok(out)
}

fn sort_key(e: &Value) -> i64 {
    e["start"].as_i64().unwrap_or_else(|| {
        let d = e["startDate"].as_str().unwrap_or("");
        let p: Vec<i64> = d.split('-').filter_map(|x| x.parse().ok()).collect();
        if p.len() == 3 { days_from_civil(p[0], p[1], p[2]) * 86_400_000 } else { 0 }
    })
}

/// Events in [from, to) from every account that has calendar access.
/// `off` lists the accounts without access; `errors` the ones that failed.
pub async fn list(app: &App, accts: &[String], from: i64, to: i64, with_text: bool) -> Value {
    let res = futures::future::join_all(accts.iter().map(|a| async move {
        if !has_calendar(app, a).await {
            return (a.clone(), Err(format!("{OFF}:{a}")));
        }
        (a.clone(), list_one(app, a, from, to, with_text).await)
    }))
    .await;
    let (mut events, mut off, mut errors) = (vec![], vec![], vec![]);
    for (a, r) in res {
        match r {
            Ok(v) => events.extend(v),
            Err(e) if e.starts_with(OFF) => off.push(a),
            Err(e) => errors.push(json!({ "account": a, "error": e })),
        }
    }
    events.sort_by_key(sort_key);
    json!({ "events": events, "off": off, "errors": errors })
}

/// The event with this iCalendar UID in the account's primary calendar. Any guest knows the
/// UID, so an invite from another organizer is a different meeting.
pub async fn find_by_uid(app: &App, account: &str, uid: &str, organizer: &str) -> Res<Option<Value>> {
    let j = call(app, account, reqwest::Method::GET, &format!("/calendars/primary/events?iCalUID={}&maxResults=10", urlencoding::encode(uid)), None).await?;
    Ok(j["items"].as_array().and_then(|l| l.iter().find(|e| e["status"] != "cancelled" && same_organizer(e, organizer)).cloned()))
}
fn same_organizer(event: &Value, organizer: &str) -> bool {
    event["organizer"]["email"].as_str().is_none_or(|e| organizer.is_empty() || e.eq_ignore_ascii_case(organizer))
}

/// Answer in Google Calendar. Ok(None): the event is not in this calendar (or I am
/// not a guest), so the caller sends an iCalendar reply by mail instead.
pub async fn rsvp(app: &App, account: &str, uid: &str, organizer: &str, answer: &str, mine: &[String]) -> Res<Option<Value>> {
    known(account)?;
    let status = response_status(answer).ok_or("Answer yes, maybe or no.")?;
    if !has_calendar(app, account).await {
        return Err(format!("{OFF}:{account}"));
    }
    let Some(ev) = find_by_uid(app, account, uid, organizer).await? else { return Ok(None) };
    let Some(attendees) = rsvp_attendees(&ev, mine, status) else { return Ok(None) };
    let id = ev["id"].as_str().ok_or("Event has no id")?;
    let r = call(app, account, reqwest::Method::PATCH, &format!("/calendars/primary/events/{}?sendUpdates=all", urlencoding::encode(id)), Some(&json!({ "attendees": attendees }))).await?;
    Ok(Some(normalize(account, &r, false)))
}

/// Answer an event that is in the calendar, found by its event id (the calendar view).
pub async fn rsvp_by_id(app: &App, account: &str, id: &str, answer: &str, mine: &[String]) -> Res<Value> {
    known(account)?;
    let status = response_status(answer).ok_or("Answer yes, maybe or no.")?;
    let ev = get(app, account, id).await?;
    let attendees = rsvp_attendees(&ev, mine, status).ok_or("You are not a guest of this event.")?;
    let r = call(app, account, reqwest::Method::PATCH, &format!("/calendars/primary/events/{}?sendUpdates=all", urlencoding::encode(id)), Some(&json!({ "attendees": attendees }))).await?;
    Ok(normalize(account, &r, true))
}

/// For an invite in a mail: is it in the calendar, what did I answer, and what clashes.
/// start/end are the invite's own times (ms), used when the event is not in the calendar.
pub async fn invite_context(app: &App, account: &str, uid: &str, organizer: Option<String>, start: Option<i64>, end: Option<i64>) -> Res<Value> {
    known(account)?;
    let on = has_calendar(app, account).await;
    let mut found = Value::Null;
    if on {
        if let Ok(Some(ev)) = find_by_uid(app, account, uid, organizer.as_deref().unwrap_or("")).await {
            found = normalize(account, &ev, false);
        }
    }
    let s = found["start"].as_i64().or(start);
    let e = found["end"].as_i64().or(end).or(s.map(|x| x + 30 * 60_000));
    let (mut clash, mut off) = (vec![], vec![]);
    if let (Some(s), Some(e)) = (s, e) {
        let all: Vec<String> = accounts().into_iter().map(|a| a.email).collect();
        let j = list(app, &all, s, e, false).await;
        clash = clashes(j["events"].as_array().map(|v| v.as_slice()).unwrap_or(&[]), s, e, uid);
        off = j["off"].as_array().cloned().unwrap_or_default();
    }
    Ok(json!({ "calendar": on, "event": found, "clashes": clash, "off": off }))
}

/// Make an event; with guests, Google sends the invites (sendUpdates=all).
pub async fn create(app: &App, req: &EventReq) -> Res<Value> {
    known(&req.account)?;
    if !has_calendar(app, &req.account).await {
        return Err(format!("{OFF}:{}: Calendar is off for this account. Sign in again and allow calendar access.", req.account));
    }
    let body = event_body(req, &format!("mv{}", rand::random::<u64>()))?;
    let r = call(app, &req.account, reqwest::Method::POST, "/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all", Some(&body)).await?;
    Ok(normalize(&req.account, &r, true))
}

/// Change an event the user may edit. Only a click in the app calls this:
/// it is not an MCP or CLI tool, so agents can never change or cancel an event.
pub async fn update(app: &App, r: &UpdateReq) -> Res<Value> {
    known(&r.account)?;
    let send = send_updates(&r.send_updates)?;
    if !has_calendar(app, &r.account).await {
        return Err(format!("{OFF}:{}: Calendar is off for this account. Sign in again and allow calendar access.", r.account));
    }
    let current = get(app, &r.account, &r.id).await?;
    if !can_edit(&current) {
        return Err("Only the organizer can change this event.".into());
    }
    let body = update_body(r, &current)?;
    let p = format!("/calendars/primary/events/{}?sendUpdates={send}", urlencoding::encode(&r.id));
    let ev = call(app, &r.account, reqwest::Method::PATCH, &p, Some(&body)).await?;
    Ok(normalize(&r.account, &ev, true))
}

/// Delete (cancel) an event I organize. `choice` is "all" or "none", from the button clicked.
/// UI only, like `update`.
pub async fn delete_checked(app: &App, account: &str, id: &str, choice: &str) -> Res<()> {
    known(account)?;
    let send = send_updates(choice)?;
    let current = get(app, account, id).await?;
    if current["organizer"]["self"].as_bool() != Some(true) {
        return Err("Only the organizer can delete this event. Answer No to leave it.".into());
    }
    delete(app, account, id, send == "all").await
}

pub async fn delete(app: &App, account: &str, id: &str, notify: bool) -> Res<()> {
    known(account)?;
    let p = format!("/calendars/primary/events/{}?sendUpdates={}", urlencoding::encode(id), if notify { "all" } else { "none" });
    call(app, account, reqwest::Method::DELETE, &p, None).await.map(|_| ())
}

pub async fn get(app: &App, account: &str, id: &str) -> Res<Value> {
    call(app, account, reqwest::Method::GET, &format!("/calendars/primary/events/{}", urlencoding::encode(id)), None).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_borrowed_uid_does_not_match_another_organizer() {
        let ev = json!({ "organizer": { "email": "Tavi@example.org" } });
        assert!(same_organizer(&ev, "tavi@example.org"));
        assert!(!same_organizer(&ev, "mallory@example.net"));
        assert!(same_organizer(&json!({}), "tavi@example.org"));
    }

    #[test]
    fn scopes() {
        assert!(scope_ok("https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.events"));
        assert!(scope_ok("https://www.googleapis.com/auth/calendar"));
        assert!(!scope_ok("https://www.googleapis.com/auth/gmail.modify"));
        assert!(!scope_ok("https://www.googleapis.com/auth/calendar.readonly"));
        assert_eq!(project_number("123456-abc.apps.googleusercontent.com"), "123456");
    }

    #[test]
    fn times() {
        assert_eq!(parse_rfc3339("2026-11-12T15:00:00Z"), Some(1794495600000));
        assert_eq!(parse_rfc3339("2026-11-12T08:00:00-07:00"), Some(1794495600000));
        assert_eq!(parse_rfc3339("2026-11-12T15:00:00.250Z"), Some(1794495600250));
        assert_eq!(parse_rfc3339("2026-11-12T20:30:00+05:30"), Some(1794495600000));
        assert_eq!(parse_rfc3339("2026-11-12"), None);
        assert_eq!(iso_utc(1794495600000), "2026-11-12T15:00:00Z");
        assert_eq!(add_days("2026-12-31", 1).as_deref(), Some("2027-01-01"));
        assert_eq!(add_days("2028-02-28", 1).as_deref(), Some("2028-02-29"));
    }

    fn ev(uid: &str, s: &str, e: &str, mine: &str) -> Value {
        json!({ "id": uid, "iCalUID": uid, "summary": uid, "status": "confirmed",
            "start": { "dateTime": s }, "end": { "dateTime": e },
            "attendees": [{ "email": "pat@example.com", "organizer": true, "responseStatus": "accepted" }, { "email": "me@example.com", "self": true, "responseStatus": mine }] })
    }

    #[test]
    fn normalize_and_clash() {
        let a = normalize("me@example.com", &ev("a", "2026-11-12T15:00:00Z", "2026-11-12T16:00:00Z", "accepted"), false);
        assert_eq!(a["myResponse"], "accepted");
        assert_eq!(a["start"], 1794495600000i64);
        let b = normalize("me@example.com", &ev("b", "2026-11-12T15:30:00Z", "2026-11-12T15:45:00Z", "declined"), false);
        let c = normalize("me@example.com", &ev("c", "2026-11-12T16:00:00Z", "2026-11-12T17:00:00Z", "needsAction"), false);
        let mut d = normalize("me@example.com", &ev("d", "2026-11-12T15:10:00Z", "2026-11-12T15:20:00Z", "tentative"), false);
        let all_day = normalize("me@example.com", &json!({ "id": "e", "iCalUID": "e", "start": { "date": "2026-11-12" }, "end": { "date": "2026-11-13" } }), false);
        let list = vec![a.clone(), b, c, d.clone(), all_day];
        // 15:00-16:00: a overlaps; b declined; c starts at the end (no overlap); d overlaps; all-day skipped.
        let got: Vec<String> = clashes(&list, 1794495600000, 1794495600000 + 3_600_000, "").iter().map(|e| e["id"].as_str().unwrap().to_string()).collect();
        assert_eq!(got, vec!["a", "d"]);
        // The invite itself is skipped by UID; a free (transparent) event does not block.
        d["busy"] = json!(false);
        let got: Vec<String> = clashes(&[a, d], 1794495600000, 1794495600000 + 3_600_000, "a").iter().map(|e| e["id"].as_str().unwrap().to_string()).collect();
        assert!(got.is_empty());
    }

    #[test]
    fn rsvp_patch() {
        let e = ev("a", "2026-11-12T15:00:00Z", "2026-11-12T16:00:00Z", "needsAction");
        let l = rsvp_attendees(&e, &[], "tentative").unwrap();
        assert_eq!(l[1]["responseStatus"], "tentative");
        assert_eq!(l[0]["responseStatus"], "accepted");
        // No `self` mark: match one of my addresses.
        let mut e2 = e.clone();
        e2["attendees"][1].as_object_mut().unwrap().remove("self");
        e2["attendees"][1]["email"] = json!("Alias@Example.com");
        assert_eq!(rsvp_attendees(&e2, &["alias@example.com".into()], "declined").unwrap()[1]["responseStatus"], "declined");
        assert!(rsvp_attendees(&e2, &["other@example.com".into()], "declined").is_none());
        assert_eq!(response_status("maybe"), Some("tentative"));
        assert_eq!(response_status("x"), None);
    }

    #[test]
    fn insert_body() {
        let r = EventReq { account: "me@example.com".into(), summary: " Plan ".into(), start_ms: 1794495600000, minutes: 30, guests: "Ann <ann@example.com>, bob@example.com, ann@example.com".into(), meet: true, time_zone: "America/Denver".into(), ..Default::default() };
        let b = event_body(&r, "req1").unwrap();
        assert_eq!(b["summary"], "Plan");
        assert_eq!(b["start"]["dateTime"], "2026-11-12T15:00:00Z");
        assert_eq!(b["end"]["dateTime"], "2026-11-12T15:30:00Z");
        assert_eq!(b["start"]["timeZone"], "America/Denver");
        assert_eq!(b["attendees"].as_array().unwrap().len(), 2);
        assert_eq!(b["attendees"][0]["displayName"], "Ann");
        assert_eq!(b["conferenceData"]["createRequest"]["conferenceSolutionKey"]["type"], "hangoutsMeet");
        let r2 = EventReq { summary: "Off".into(), all_day: true, start_date: "2026-12-31".into(), days: 2, ..Default::default() };
        let b2 = event_body(&r2, "x").unwrap();
        assert_eq!(b2["end"]["date"], "2027-01-02");
        assert!(b2.get("conferenceData").is_none() && b2.get("attendees").is_none());
        assert!(event_body(&EventReq { summary: "".into(), ..Default::default() }, "x").is_err());
        assert!(event_body(&EventReq { summary: "A".into(), start_ms: 1, minutes: 0, ..Default::default() }, "x").is_err());
    }

    #[test]
    fn send_updates_has_no_default() {
        assert_eq!(send_updates("all").unwrap(), "all");
        assert_eq!(send_updates("none").unwrap(), "none");
        for bad in ["", "ALL", "yes", "externalOnly", "true"] {
            assert!(send_updates(bad).is_err(), "{bad} must be refused");
        }
        // A request with no choice fails before any body is built or sent.
        let r: UpdateReq = serde_json::from_value(json!({ "account": "me@example.com", "id": "e1", "summary": "A" })).unwrap();
        assert!(send_updates(&r.send_updates).is_err());
    }

    #[test]
    fn edit_rights() {
        assert!(can_edit(&json!({ "organizer": { "self": true } })));
        assert!(can_edit(&json!({ "organizer": { "email": "o@example.com" }, "guestsCanModify": true })));
        assert!(!can_edit(&json!({ "organizer": { "email": "o@example.com" } })));
        assert!(!can_edit(&json!({ "organizer": { "self": true }, "eventType": "fromGmail" })));
        assert!(!can_edit(&json!({ "organizer": { "self": true }, "locked": true })));
        let n = normalize("me@example.com", &json!({ "id": "a", "organizer": { "self": true }, "recurringEventId": "r", "start": { "dateTime": "2026-11-12T15:00:00Z" }, "end": { "dateTime": "2026-11-12T16:00:00Z" },
            "attendees": [{ "email": "me@example.com", "self": true, "organizer": true }, { "email": "room@room.test", "resource": true }] }), true);
        assert_eq!(n["canEdit"], true);
        assert_eq!(n["recurring"], true);
        assert_eq!(n["guests"][0]["self"], true);
        assert_eq!(n["guests"][1]["resource"], true);
        assert_eq!(n["descriptionCut"], false);
    }

    #[test]
    fn patch_body() {
        let cur = json!({ "attendees": [
            { "email": "me@example.com", "self": true, "organizer": true, "responseStatus": "accepted" },
            { "email": "Ann@example.com", "responseStatus": "accepted", "displayName": "Ann" },
            { "email": "bob@example.com", "responseStatus": "declined" },
            { "email": "room@room.test", "resource": true, "responseStatus": "accepted" } ] });
        // Only the title: nothing else is in the body.
        let r = UpdateReq { summary: Some(" New name ".into()), send_updates: "none".into(), ..Default::default() };
        let b = update_body(&r, &cur).unwrap();
        assert_eq!(b, json!({ "summary": "New name" }));
        // Guests: Ann stays with her answer, Bob is removed, Cy is new; me and the room stay.
        let r = UpdateReq { guests: Some("ann@example.com, Cy <cy@example.com>, cy@example.com".into()), ..Default::default() };
        let b = update_body(&r, &cur).unwrap();
        let l = b["attendees"].as_array().unwrap();
        let emails: Vec<&str> = l.iter().map(|a| a["email"].as_str().unwrap()).collect();
        assert_eq!(emails, vec!["me@example.com", "room@room.test", "Ann@example.com", "cy@example.com"]);
        assert_eq!(l[2]["responseStatus"], "accepted");
        assert_eq!(l[3]["displayName"], "Cy");
        assert!(l[3].get("responseStatus").is_none());
        // A guest who may modify: the organizer stays even when the form leaves them out.
        let cur2 = json!({ "attendees": [
            { "email": "boss@example.com", "organizer": true, "responseStatus": "accepted" },
            { "email": "me@example.com", "self": true, "responseStatus": "accepted" },
            { "email": "ann@example.com", "responseStatus": "needsAction" } ] });
        let b = update_body(&UpdateReq { guests: Some("".into()), ..Default::default() }, &cur2).unwrap();
        let emails: Vec<&str> = b["attendees"].as_array().unwrap().iter().map(|a| a["email"].as_str().unwrap()).collect();
        assert_eq!(emails, vec!["boss@example.com", "me@example.com"]);
        // New time, timed -> timed.
        let t = EventTime { start_ms: 1794495600000, minutes: 90, time_zone: "America/Denver".into(), ..Default::default() };
        let b = update_body(&UpdateReq { time: Some(t.clone()), ..Default::default() }, &cur).unwrap();
        assert_eq!(b["start"], json!({ "dateTime": "2026-11-12T15:00:00Z", "timeZone": "America/Denver" }));
        assert_eq!(b["end"]["dateTime"], "2026-11-12T16:30:00Z");
        // All-day -> timed clears the date; timed -> all-day clears dateTime and timeZone.
        let b = update_body(&UpdateReq { time: Some(EventTime { was_all_day: true, ..t }), ..Default::default() }, &cur).unwrap();
        assert!(b["start"]["date"].is_null() && b["start"].as_object().unwrap().contains_key("date"));
        let d = EventTime { all_day: true, start_date: "2026-12-31".into(), days: 2, ..Default::default() };
        let b = update_body(&UpdateReq { time: Some(d), ..Default::default() }, &cur).unwrap();
        assert_eq!(b["start"]["date"], "2026-12-31");
        assert_eq!(b["end"]["date"], "2027-01-02");
        assert!(b["start"].as_object().unwrap().contains_key("dateTime") && b["start"]["dateTime"].is_null());
        // Clearing the location and notes is a change; an empty title or no change is refused.
        let b = update_body(&UpdateReq { location: Some("".into()), description: Some(" ".into()), ..Default::default() }, &cur).unwrap();
        assert_eq!(b, json!({ "location": "", "description": "" }));
        assert!(update_body(&UpdateReq { summary: Some("  ".into()), ..Default::default() }, &cur).is_err());
        assert!(update_body(&UpdateReq::default(), &cur).is_err());
        assert!(update_body(&UpdateReq { time: Some(EventTime { start_ms: 1794495600000, minutes: 0, ..Default::default() }), ..Default::default() }, &cur).is_err());
        // The UI's JSON shape deserializes.
        let r: UpdateReq = serde_json::from_value(json!({ "account": "me@example.com", "id": "e1", "sendUpdates": "all",
            "time": { "allDay": false, "startMs": 1794495600000i64, "minutes": 60, "wasAllDay": false, "timeZone": "UTC" } })).unwrap();
        assert_eq!(r.send_updates, "all");
        assert_eq!(r.time.unwrap().minutes, 60);
    }

    #[test]
    fn errors() {
        let j = json!({ "error": { "code": 403, "message": "Request had insufficient authentication scopes.", "errors": [{ "reason": "insufficientPermissions" }] } });
        assert!(api_error("me@example.com", 403, &j, "1-a").starts_with("calendar-off:me@example.com"));
        let j = json!({ "error": { "code": 403, "message": "Google Calendar API has not been used in project 99 before or it is disabled.", "errors": [{ "reason": "accessNotConfigured" }] } });
        assert!(api_error("me@example.com", 403, &j, "99-a").contains("project=99"));
    }
}
