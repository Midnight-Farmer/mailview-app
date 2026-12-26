//! The command line for people: `mailview help`, `mailview list`, `mailview read …`.
//!
//! Every agent tool (mcp.rs `tools()`) is also a command, so the CLI and the MCP tools
//! never drift apart: names, arguments and help text come from the same schema.
//! A command sends one `tools/call` line to the running app over its local socket
//! (mode 600) and prints the answer as a table or text. `--json` prints the raw answer.

use serde_json::{json, Map, Value};

const EXIT_OK: i32 = 0;
const EXIT_FAIL: i32 = 1;
const EXIT_USAGE: i32 = 2;

/// One command made from a tool, with its human name and short words for the help list.
struct Cmd {
    tool: &'static str,
    name: &'static str,
    aliases: &'static [&'static str],
    group: &'static str,
    summary: &'static str,
    /// Optional arguments that may also be given without a flag, after the required ones.
    extra_positional: &'static [&'static str],
    /// Arguments fixed by a shortcut (for example `done` = update_thread action=done).
    preset: &'static [(&'static str, &'static str)],
    examples: &'static [&'static str],
}

const GROUPS: &[&str] = &["Read mail", "Change mail", "Drafts (you send)", "Attachments", "Calendar", "People", "Sorting"];

const CMDS: &[Cmd] = &[
    Cmd { tool: "list_accounts", name: "accounts", aliases: &["list-accounts"], group: "Read mail", summary: "Show the Gmail accounts", extra_positional: &[], preset: &[], examples: &["mailview accounts"] },
    Cmd { tool: "list_threads", name: "list", aliases: &["ls", "list-threads"], group: "Read mail", summary: "List conversations in a view (default: inbox)", extra_positional: &["view"], preset: &[],
          examples: &["mailview list", "mailview list starred -n 10", "mailview list --account accounts --unread-only", "mailview list label:Receipts"] },
    Cmd { tool: "search", name: "search", aliases: &["find"], group: "Read mail", summary: "Search mail (local, or Gmail with --gmail)", extra_positional: &[], preset: &[],
          examples: &["mailview search from:alex invoice", "mailview search --gmail 'has:attachment newer_than:7d'"] },
    Cmd { tool: "read_thread", name: "read", aliases: &["read-thread", "cat"], group: "Read mail", summary: "Read a conversation as plain text", extra_positional: &[], preset: &[],
          examples: &["mailview read accounts 19a2b3c4d5e6f7a8"] },
    Cmd { tool: "list_waiting", name: "waiting", aliases: &["list-waiting"], group: "Read mail", summary: "Conversations waiting for a reply to you", extra_positional: &[], preset: &[], examples: &["mailview waiting --days 5"] },
    Cmd { tool: "list_snoozed", name: "snoozed", aliases: &["list-snoozed"], group: "Read mail", summary: "Snoozed conversations and when they come back", extra_positional: &[], preset: &[], examples: &["mailview snoozed"] },
    Cmd { tool: "list_scheduled", name: "scheduled", aliases: &["list-scheduled"], group: "Read mail", summary: "Messages waiting for send later", extra_positional: &[], preset: &[], examples: &["mailview scheduled"] },
    Cmd { tool: "list_labels", name: "labels", aliases: &["list-labels"], group: "Read mail", summary: "The labels of an account", extra_positional: &[], preset: &[], examples: &["mailview labels accounts"] },
    Cmd { tool: "open_in_app", name: "show", aliases: &["open-in-app"], group: "Read mail", summary: "Show a conversation in the Mailview window", extra_positional: &[], preset: &[], examples: &["mailview show accounts 19a2b3c4d5e6f7a8"] },
    Cmd { tool: "update_thread", name: "done", aliases: &["archive"], group: "Change mail", summary: "Archive a conversation", extra_positional: &[], preset: &[("action", "done")], examples: &["mailview done accounts 19a2b3c4d5e6f7a8"] },
    Cmd { tool: "update_thread", name: "undone", aliases: &["unarchive"], group: "Change mail", summary: "Put a conversation back in the inbox", extra_positional: &[], preset: &[("action", "undone")], examples: &[] },
    Cmd { tool: "update_thread", name: "star", aliases: &[], group: "Change mail", summary: "Star a conversation", extra_positional: &[], preset: &[("action", "star")], examples: &[] },
    Cmd { tool: "update_thread", name: "unstar", aliases: &[], group: "Change mail", summary: "Remove the star", extra_positional: &[], preset: &[("action", "unstar")], examples: &[] },
    Cmd { tool: "update_thread", name: "mark-read", aliases: &[], group: "Change mail", summary: "Mark a conversation read", extra_positional: &[], preset: &[("action", "read")], examples: &[] },
    Cmd { tool: "update_thread", name: "mark-unread", aliases: &[], group: "Change mail", summary: "Mark a conversation unread", extra_positional: &[], preset: &[("action", "unread")], examples: &[] },
    Cmd { tool: "update_thread", name: "label", aliases: &["add-label"], group: "Change mail", summary: "Add a label", extra_positional: &["label"], preset: &[("action", "add_label")], examples: &["mailview label accounts 19a2b3c4d5e6f7a8 Receipts"] },
    Cmd { tool: "update_thread", name: "unlabel", aliases: &["remove-label"], group: "Change mail", summary: "Remove a label", extra_positional: &["label"], preset: &[("action", "remove_label")], examples: &[] },
    Cmd { tool: "update_thread", name: "update-thread", aliases: &["update"], group: "Change mail", summary: "Any change: done, star, read, mute, trash, block, …", extra_positional: &["label"], preset: &[],
          examples: &["mailview update-thread accounts 19a2b3c4d5e6f7a8 mute"] },
    Cmd { tool: "snooze", name: "snooze", aliases: &[], group: "Change mail", summary: "Snooze a conversation until a time (3h, 2d, 2026-12-08T09:00)", extra_positional: &[], preset: &[],
          examples: &["mailview snooze accounts 19a2b3c4d5e6f7a8 2d", "mailview snooze accounts 19a2b3c4d5e6f7a8 3d --remind-if-no-reply"] },
    Cmd { tool: "thread_notify", name: "watch", aliases: &[], group: "Change mail", summary: "Notify for every new message in a conversation", extra_positional: &["account"], preset: &[("mode", "watch")],
          examples: &["mailview watch 19a2b3c4d5e6f7a8", "mailview watch 19a2b3c4d5e6f7a8 --account work"] },
    Cmd { tool: "thread_notify", name: "silence", aliases: &[], group: "Change mail", summary: "Never notify for a conversation (it still lands in the inbox)", extra_positional: &["account"], preset: &[("mode", "silence")],
          examples: &["mailview silence 19a2b3c4d5e6f7a8"] },
    Cmd { tool: "thread_notify", name: "notify-default", aliases: &["unwatch", "unsilence"], group: "Change mail", summary: "Notify for a conversation as Settings say (VIPs or all)", extra_positional: &["account"], preset: &[("mode", "default")],
          examples: &["mailview notify-default 19a2b3c4d5e6f7a8"] },
    Cmd { tool: "thread_notify", name: "thread-notify", aliases: &[], group: "Change mail", summary: "Notifications for a conversation: watch, silence or default", extra_positional: &["account"], preset: &[],
          examples: &["mailview thread-notify 19a2b3c4d5e6f7a8 silence"] },
    Cmd { tool: "unsnooze", name: "unsnooze", aliases: &[], group: "Change mail", summary: "Put a snoozed conversation back now", extra_positional: &[], preset: &[], examples: &[] },
    Cmd { tool: "create_draft", name: "draft", aliases: &["create-draft"], group: "Drafts (you send)", summary: "Save a Gmail draft for review in Mailview", extra_positional: &[], preset: &[],
          examples: &["mailview draft work@example.com 'Thanks, got it.' --reason 'Confirm receipt.' --reply-to-thread-id 19a2b3c4d5e6f7a8"] },
    Cmd { tool: "create_event_draft", name: "event-draft", aliases: &["create-event-draft"], group: "Drafts (you send)", summary: "Open a filled New event form (it does not send invites)", extra_positional: &[], preset: &[],
          examples: &["mailview event-draft work@example.com 'Call with Ann' 2026-12-08T10:00 --minutes 45"] },
    Cmd { tool: "list_attachments", name: "attachments", aliases: &["list-attachments", "atts"], group: "Attachments", summary: "Find attachments", extra_positional: &["query"], preset: &[],
          examples: &["mailview attachments --account accounts invoice newer_than:30d", "mailview attachments --cached-only filename:pdf"] },
    Cmd { tool: "save_attachment", name: "save", aliases: &["save-attachment"], group: "Attachments", summary: "Save an attachment to a folder on this Mac", extra_positional: &[], preset: &[],
          examples: &["mailview save accounts 18f0c1d2e3 --filename invoice.pdf --dest-dir ~/Downloads/AP"] },
    Cmd { tool: "list_events", name: "events", aliases: &["list-events", "cal"], group: "Calendar", summary: "Calendar events (default: the next 7 days)", extra_positional: &[], preset: &[],
          examples: &["mailview events", "mailview events --days 1 --details"] },
    Cmd { tool: "get_person", name: "person", aliases: &["get-person", "who"], group: "People", summary: "What Mailview knows about a person", extra_positional: &[], preset: &[], examples: &["mailview person ann@example.com"] },
    Cmd { tool: "sort_preview", name: "sort-preview", aliases: &[], group: "Sorting", summary: "Show how the inbox would be sorted (changes nothing)", extra_positional: &[], preset: &[], examples: &["mailview sort-preview -n 20"] },
    Cmd { tool: "sort_apply", name: "sort-apply", aliases: &[], group: "Sorting", summary: "Sort the inbox now (label and archive only)", extra_positional: &[], preset: &[], examples: &[] },
    Cmd { tool: "sort_undo", name: "sort-undo", aliases: &[], group: "Sorting", summary: "Undo a sort run (default: the last one)", extra_positional: &[], preset: &[], examples: &[] },
];

/// Commands that are not agent tools.
const APP_CMDS: &[(&str, &str)] = &[
    ("serve", "Run Mailview without opening a window"),
    ("standby on|off|status", "Keep phone mail running after logout (host Mac only)"),
    ("pair", "Print a one-use code to pair another device (run on the host Mac)"),
    ("link <url> <code>", "Pair this Mac with the host Mac (works over ssh)"),
    ("mcp", "Run the MCP bridge for Claude (stdio)"),
    ("selftest '<json>'", "Run a self-test in the running app"),
    ("completions zsh", "Print a zsh completion script"),
    ("build", "Build and install the app (the bin/mailview wrapper only)"),
    ("help [command]", "Show help for Mailview or one command"),
    ("version", "Show the version"),
];

/// Decide what to do with the command line. None: start the app window (no command).
pub fn main(args: &[String]) -> Option<i32> {
    let words: Vec<&String> = args.iter().filter(|a| !is_app_flag(a)).collect();
    let first = words.first()?.as_str();
    Some(match first {
        "-h" | "--help" | "help" => help(words.get(1).map(|s| s.as_str())),
        "-V" | "--version" | "version" => {
            println!("mailview {}", env!("CARGO_PKG_VERSION"));
            EXIT_OK
        }
        "mcp" => crate::mcp::bridge(),
        "serve" if wants_help(&words) => app_help("serve"),
        "serve" if words.len() != 1 && !(words.len() == 2 && words[1] == "--standby") => {
            eprintln!("Usage: mailview serve [--standby]");
            EXIT_USAGE
        }
        "serve" => match if words.len() == 2 { crate::standby::run() } else { crate::serve() } {
            Ok(()) => EXIT_OK,
            Err(e) => { eprintln!("{e}"); EXIT_FAIL }
        },
        "standby" if wants_help(&words) => app_help("standby"),
        "standby" => {
            let result = match words.get(1).map(|s| s.as_str()).filter(|_| words.len() == 2) {
                Some("status") => Ok(crate::standby::standby_status()),
                Some(action @ ("on" | "off")) => crate::standby::set_standby(action == "on"),
                _ => { eprintln!("Usage: mailview standby on|off|status"); return Some(EXIT_USAGE); }
            };
            match result {
                Ok(v) => { println!("{}", v["status"].as_str().unwrap_or_default()); EXIT_OK }
                Err(e) => { eprintln!("{e}"); EXIT_FAIL }
            }
        }
        "pair" if wants_help(&words) => app_help("pair"),
        "pair" => crate::remote::cli(),
        "link" if wants_help(&words) => app_help("link"),
        "link" => crate::remote::link_cli(),
        "selftest" if wants_help(&words) => app_help("selftest"),
        "selftest" => crate::selftest::cli(),
        "completions" => completions(words.get(1).map(|s| s.as_str())),
        "tools" => {
            // The raw agent tool list, for scripts.
            println!("{}", serde_json::to_string_pretty(&crate::mcp::tools()).unwrap_or_default());
            EXIT_OK
        }
        "build" => {
            eprintln!("`mailview build` is in the shell wrapper (bin/mailview in the repo), not in the app.");
            EXIT_USAGE
        }
        name => match find(name) {
            Some(c) => run(c, &words[1..].iter().map(|s| s.as_str()).collect::<Vec<_>>()),
            None => {
                eprintln!("mailview: unknown command \"{}\".", crate::mcp::display_safe(name, false));
                if let Some(s) = suggest(name) {
                    eprintln!("Did you mean: mailview {s}");
                }
                eprintln!("Run `mailview help` to see the commands.");
                EXIT_USAGE
            }
        },
    })
}

/// Flags that macOS or the launcher pass to the app itself.
fn is_app_flag(a: &str) -> bool {
    a == "--background" || a.starts_with("-psn_")
}

fn wants_help(words: &[&String]) -> bool {
    words.iter().skip(1).any(|w| *w == "-h" || *w == "--help")
}

fn find(name: &str) -> Option<&'static Cmd> {
    let n = name.replace('_', "-");
    CMDS.iter().find(|c| c.name == n || c.aliases.contains(&n.as_str()) || c.tool.replace('_', "-") == n && c.preset.is_empty())
}

fn all_names() -> Vec<&'static str> {
    let mut v: Vec<&str> = CMDS.iter().map(|c| c.name).collect();
    v.extend(["serve", "standby", "pair", "link", "mcp", "selftest", "completions", "help", "version", "tools"]);
    v
}

fn suggest(name: &str) -> Option<&'static str> {
    let n = name.to_lowercase();
    let mut best: Option<(usize, &str)> = None;
    for c in CMDS.iter().flat_map(|c| std::iter::once(c.name).chain(c.aliases.iter().copied())).chain(all_names()) {
        let d = distance(&n, c);
        if d <= 2 && best.is_none_or(|(b, _)| d < b) {
            best = Some((d, c));
        }
    }
    best.map(|(_, c)| find(c).map(|x| x.name).unwrap_or(c))
}

fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut cur = vec![i + 1];
        for (j, cb) in b.iter().enumerate() {
            cur.push((prev[j] + usize::from(ca != *cb)).min(prev[j + 1] + 1).min(cur[j] + 1));
        }
        prev = cur;
    }
    prev[b.len()]
}

// ---------- the schema of one command ----------

struct Param {
    key: String,
    kind: String,
    desc: String,
    default: Option<Value>,
    choices: Vec<String>,
    required: bool,
}

fn schema(tool: &str) -> Option<Value> {
    crate::mcp::tools().as_array()?.iter().find(|t| t["name"] == tool).cloned()
}

fn params(c: &Cmd) -> (Vec<Param>, Value) {
    let t = schema(c.tool).unwrap_or(Value::Null);
    let req: Vec<String> = t["inputSchema"]["required"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect();
    let mut out = vec![];
    if let Some(props) = t["inputSchema"]["properties"].as_object() {
        for (k, v) in props {
            if c.preset.iter().any(|(p, _)| p == k) {
                continue;
            }
            out.push(Param {
                key: k.clone(),
                kind: v["type"].as_str().unwrap_or("string").to_string(),
                desc: v["description"].as_str().unwrap_or("").to_string(),
                default: v.get("default").cloned(),
                choices: v["enum"].as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect(),
                required: req.contains(k),
            });
        }
    }
    (out, t)
}

/// Positional order: the required arguments as the schema lists them, then the extra ones.
fn positional(c: &Cmd, ps: &[Param], t: &Value) -> Vec<String> {
    let mut v: Vec<String> = t["inputSchema"]["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str())
        .filter(|k| !c.preset.iter().any(|(p, _)| p == k))
        .map(String::from)
        .collect();
    for k in c.extra_positional {
        if ps.iter().any(|p| p.key == *k) && !v.iter().any(|x| x == k) {
            v.push(k.to_string());
        }
    }
    v
}

fn flag(key: &str) -> String {
    format!("--{}", key.replace('_', "-"))
}

/// Words that join into one value: a search query or a message body can be several words.
fn greedy(key: &str) -> bool {
    matches!(key, "query" | "body" | "title")
}

// ---------- parsing ----------

#[derive(Debug, PartialEq)]
struct Parsed {
    args: Map<String, Value>,
    json: bool,
    help: bool,
}

fn parse(c: &Cmd, words: &[&str]) -> Result<Parsed, String> {
    let (ps, t) = params(c);
    let order = positional(c, &ps, &t);
    let mut args = Map::new();
    for (k, v) in c.preset {
        args.insert(k.to_string(), json!(v));
    }
    let (mut json_out, mut help) = (false, false);
    let mut loose: Vec<String> = vec![];
    let mut i = 0;
    let mut only_positional = false;
    while i < words.len() {
        let w = words[i];
        i += 1;
        // Only --long options and -n/-a/-h are options: a search word like -unsubscribe is a word.
        if only_positional || !(w.starts_with("--") || matches!(w, "-n" | "-a" | "-h")) || w.parse::<f64>().is_ok() {
            loose.push(w.to_string());
            continue;
        }
        match w {
            "--" => {
                only_positional = true;
                continue;
            }
            "--json" => {
                json_out = true;
                continue;
            }
            "-h" | "--help" => {
                help = true;
                continue;
            }
            _ => {}
        }
        let (name, inline) = match w.split_once('=') {
            Some((n, v)) => (n.to_string(), Some(v.to_string())),
            None => (w.to_string(), None),
        };
        let (name, negate) = match name.as_str() {
            "-n" => ("--limit".to_string(), false),
            "-a" => ("--account".to_string(), false),
            n if n.starts_with("--no-") => (format!("--{}", &n[5..]), true),
            n => (n.to_string(), false),
        };
        let key = name.trim_start_matches('-').replace('-', "_");
        let Some(p) = ps.iter().find(|p| p.key == key) else {
            let known: Vec<String> = ps.iter().map(|p| flag(&p.key)).collect();
            return Err(format!("unknown option {w}. Options: {}", if known.is_empty() { "none".into() } else { known.join(", ") }));
        };
        if p.kind == "boolean" {
            let v = match inline.as_deref() {
                None => !negate,
                Some("true" | "yes" | "1") => !negate,
                Some("false" | "no" | "0") => negate,
                Some(x) => return Err(format!("{} takes true or false, not \"{x}\"", flag(&p.key))),
            };
            args.insert(p.key.clone(), json!(v));
            continue;
        }
        if negate {
            return Err(format!("unknown option {w}"));
        }
        let raw = match inline {
            Some(v) => v,
            None if i < words.len() => {
                i += 1;
                words[i - 1].to_string()
            }
            None => return Err(format!("{} needs a value", flag(&p.key))),
        };
        put(&mut args, p, &raw)?;
    }
    // Positional words fill the arguments in order; the last greedy one takes the rest.
    let mut rest = loose.into_iter();
    let free: Vec<&String> = order.iter().filter(|k| !args.contains_key(k.as_str())).collect();
    for (n, k) in free.iter().enumerate() {
        let Some(p) = ps.iter().find(|p| &p.key == *k) else { continue };
        let val = if n + 1 == free.len() && greedy(k) && order.last() == Some(*k) {
            let all: Vec<String> = rest.by_ref().collect();
            if all.is_empty() { None } else { Some(all.join(" ")) }
        } else {
            rest.next()
        };
        match val {
            Some(v) => put(&mut args, p, &v)?,
            None => break,
        }
    }
    let extra: Vec<String> = rest.collect();
    if !extra.is_empty() && !help {
        return Err(format!("too many arguments: {}", extra.join(" ")));
    }
    if !help {
        let missing: Vec<String> = ps.iter().filter(|p| p.required && !args.contains_key(&p.key)).map(|p| format!("<{}>", p.key)).collect();
        if !missing.is_empty() {
            return Err(format!("missing {}", missing.join(" ")));
        }
    }
    Ok(Parsed { args, json: json_out, help })
}

fn put(args: &mut Map<String, Value>, p: &Param, raw: &str) -> Result<(), String> {
    let v = match p.kind.as_str() {
        "integer" => json!(raw.parse::<i64>().map_err(|_| format!("{} takes a whole number, not \"{raw}\"", flag(&p.key)))?),
        "number" => {
            let n = raw.parse::<f64>().ok().filter(|n| n.is_finite()).ok_or_else(|| format!("{} takes a number, not \"{raw}\"", flag(&p.key)))?;
            json!(n)
        }
        "array" => {
            let mut list = args.get(&p.key).and_then(|v| v.as_array().cloned()).unwrap_or_default();
            list.push(json!(expand_home(raw)));
            json!(list)
        }
        _ => {
            if !p.choices.is_empty() && !p.choices.iter().any(|c| c == raw) {
                return Err(format!("<{}> is one of: {}", p.key, p.choices.join(", ")));
            }
            json!(if p.key == "dest_dir" { expand_home(raw) } else { raw.to_string() })
        }
    };
    args.insert(p.key.clone(), v);
    Ok(())
}

fn expand_home(s: &str) -> String {
    if let Some(rest) = s.strip_prefix("~/") {
        let home = crate::home();
        if !home.as_os_str().is_empty() { return format!("{}/{rest}", home.display()); }
    }
    s.to_string()
}

// ---------- running ----------

fn run(c: &Cmd, words: &[&str]) -> i32 {
    let p = match parse(c, words) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("mailview {}: {}", c.name, crate::mcp::display_safe(&e, false));
            eprintln!("Usage: {}", usage(c));
            eprintln!("Run `mailview help {}` for more.", c.name);
            return EXIT_USAGE;
        }
    };
    if p.help {
        print!("{}", cmd_help(c));
        return EXIT_OK;
    }
    let mut args = p.args;
    if let Some(Value::String(a)) = args.get("account").cloned() {
        match resolve_account(&a) {
            Ok(full) => {
                args.insert("account".into(), json!(full));
            }
            Err(e) => {
                eprintln!("mailview {}: {}", c.name, crate::mcp::display_safe(&e, false));
                return EXIT_USAGE;
            }
        }
    }
    let (ok, v) = match call(c.tool, &Value::Object(args.clone())) {
        Ok(x) => x,
        Err(e) => {
            eprintln!("mailview: {}", crate::mcp::display_safe(&e, false));
            return EXIT_FAIL;
        }
    };
    if !ok {
        eprintln!("mailview {}: {}", c.name, crate::mcp::display_safe(v.as_str().unwrap_or("Command failed."), false));
        return EXIT_FAIL;
    }
    if p.json {
        println!("{}", crate::mcp::display_safe(&serde_json::to_string_pretty(&v).unwrap_or_default(), true));
    } else {
        print!("{}", crate::mcp::display_safe(&show(c.tool, &v, &Value::Object(args), Clock::now()), false));
    }
    EXIT_OK
}

/// Send one tool call to the running app. Ok((true, result)) or Ok((false, error text)).
#[cfg(unix)]
fn call(tool: &str, args: &Value) -> Result<(bool, Value), String> {
    use std::io::{BufRead, BufReader, Write};
    let mut s = crate::mcp::connect().ok_or("Mailview is not running and did not start.")?;
    let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(180)));
    if matches!(tool, "create_draft" | "create_event_draft") {
        let init = json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": { "clientInfo": { "name": "Terminal" } } });
        writeln!(s, "{init}").map_err(|e| e.to_string())?;
        let mut answer = String::new();
        BufReader::new(&s).read_line(&mut answer).map_err(|e| e.to_string())?;
    }
    let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": tool, "arguments": args } });
    writeln!(s, "{msg}").map_err(|e| format!("Cannot talk to Mailview: {e}"))?;
    let mut line = String::new();
    BufReader::new(s).read_line(&mut line).map_err(|e| format!("No answer from Mailview: {e}"))?;
    let v: Value = serde_json::from_str(line.trim()).map_err(|_| "Mailview gave an answer this CLI cannot read. Is the app older than the CLI?".to_string())?;
    if let Some(e) = v.get("error") {
        return Ok((false, e["message"].clone()));
    }
    let text = v["result"]["content"][0]["text"].as_str().unwrap_or("").to_string();
    let err = v["result"]["isError"].as_bool().unwrap_or(false);
    let mut frame = serde_json::from_str::<Value>(&text).map_err(|_| "Mailview gave an invalid tool response.")?;
    let body = frame.get_mut("untrusted").ok_or("Mailview did not frame its response.")?.take();
    Ok((!err, body))
}
#[cfg(not(unix))]
fn call(_tool: &str, _args: &Value) -> Result<(bool, Value), String> {
    Err("The Mailview CLI needs a Unix socket (macOS or Linux).".into())
}

/// "accounts" or "work" means the one account that contains it. "all" and full addresses pass.
fn resolve_account(a: &str) -> Result<String, String> {
    if a == "all" || a.contains('@') {
        return Ok(a.to_string());
    }
    let (ok, v) = call("list_accounts", &json!({}))?;
    if !ok {
        return Err(v.as_str().unwrap_or("Cannot list the accounts.").to_string());
    }
    let list: Vec<String> = v.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
    pick_account(a, &list)
}

fn pick_account(a: &str, list: &[String]) -> Result<String, String> {
    let n = a.to_lowercase();
    let starts: Vec<&String> = list.iter().filter(|x| x.to_lowercase().starts_with(&n)).collect();
    let hits = if starts.len() == 1 { starts } else { list.iter().filter(|x| x.to_lowercase().contains(&n)).collect() };
    match hits.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(format!("no account matches \"{a}\". Accounts: {}", list.join(", "))),
        many => Err(format!("\"{a}\" matches more than one account: {}", many.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "))),
    }
}

// ---------- output ----------

/// Local time, worked out once (UTC offset from `date`), so a test can fix it.
#[derive(Clone, Copy)]
struct Clock {
    now_ms: i64,
    offset_ms: i64,
}

impl Clock {
    fn now() -> Clock {
        let now_ms = crate::now_ms();
        Clock { now_ms, offset_ms: crate::mcp::local_offset_ms(now_ms) }
    }
    /// (YYYYMMDD, HH:MM) in local time.
    fn parts(&self, ms: i64) -> (String, String) {
        let s = crate::mcp::features_stamp(ms + self.offset_ms);
        (s[0..8].to_string(), format!("{}:{}", &s[9..11], &s[11..13]))
    }
    /// Today: 14:02. This year: Dec 3. Older: 2025-12-03.
    fn short(&self, ms: i64) -> String {
        let (d, hm) = self.parts(ms);
        let (today, _) = self.parts(self.now_ms);
        if d == today {
            return hm;
        }
        const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        let mon = M[d[4..6].parse::<usize>().unwrap_or(1).clamp(1, 12) - 1];
        let day = d[6..8].trim_start_matches('0');
        if d[0..4] == today[0..4] { format!("{mon} {day}") } else { format!("{}-{}-{}", &d[0..4], &d[4..6], &d[6..8]) }
    }
    /// Mon Dec 8 10:00, for calendar events.
    fn long(&self, ms: i64) -> String {
        let (d, hm) = self.parts(ms);
        let days = (ms + self.offset_ms).div_euclid(86_400_000);
        const W: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
        const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        let mon = M[d[4..6].parse::<usize>().unwrap_or(1).clamp(1, 12) - 1];
        format!("{} {mon} {:>2} {hm}", W[days.rem_euclid(7) as usize], d[6..8].trim_start_matches('0'))
    }
}

fn iso_ms(v: &Value) -> Option<i64> {
    v.as_str().and_then(crate::calendar::parse_rfc3339)
}

fn cut(s: &str, n: usize) -> String {
    let s: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.chars().count() <= n {
        return format!("{s:<n$}");
    }
    let mut t: String = s.chars().take(n.saturating_sub(1)).collect();
    t.push('…');
    t
}

fn name_of(from: &str) -> String {
    let f = from.trim();
    match f.split_once('<') {
        Some((n, _)) if !n.trim().is_empty() => n.trim().trim_matches('"').to_string(),
        Some((_, e)) => e.trim_end_matches('>').to_string(),
        None => f.to_string(),
    }
}

fn size(n: i64) -> String {
    match n {
        n if n >= 1_048_576 => format!("{:.1} MB", n as f64 / 1_048_576.0),
        n if n >= 1024 => format!("{} KB", n / 1024),
        n => format!("{n} B"),
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

/// Thread rows as a table. The account column shows only when rows come from more than one.
fn thread_table(rows: &[Value], clock: Clock, extra: Option<&str>) -> String {
    if rows.is_empty() {
        return "No conversations.\n".into();
    }
    let multi = rows.iter().map(|r| s(&r["account"])).collect::<std::collections::HashSet<_>>().len() > 1;
    let mut out = String::new();
    for r in rows {
        let mark = format!("{}{}", if r["unread"] == true { "●" } else { " " }, if r["starred"] == true { "★" } else { " " });
        let date = iso_ms(&r["date"]).map(|ms| clock.short(ms)).unwrap_or_default();
        let n = r["messages"].as_i64().unwrap_or(1);
        let subj = if n > 1 { format!("{} ({n})", s(&r["subject"])) } else { s(&r["subject"]).to_string() };
        let mut line = format!("{mark} {:<10}  {}  {}  {}", date, cut(&name_of(s(&r["from"])), 22), cut(&subj, 50), s(&r["thread_id"]));
        if multi {
            line.push_str(&format!("  {}", s(&r["account"])));
        }
        if let Some(k) = extra {
            if let Some(ms) = iso_ms(&r[k]) {
                line.push_str(&format!("  until {}", clock.long(ms)));
            }
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    let acct = s(&rows[0]["account"]);
    let hint = if multi { "<account>".to_string() } else { acct.to_string() };
    out.push_str(&format!("\n{} conversation{}. Read one: mailview read {hint} <thread_id>\n", rows.len(), if rows.len() == 1 { "" } else { "s" }));
    out
}

fn show(tool: &str, v: &Value, args: &Value, clock: Clock) -> String {
    let rows = v.as_array().cloned().unwrap_or_default();
    match tool {
        "list_accounts" | "list_labels" => {
            let mut out = String::new();
            for r in &rows {
                let line = if r.is_string() { s(r).to_string() } else { s(&r["name"]).to_string() };
                out.push_str(&line);
                out.push('\n');
            }
            if rows.is_empty() {
                out.push_str("None.\n");
            }
            out
        }
        "list_threads" | "search" | "list_waiting" => thread_table(&rows, clock, None),
        "list_snoozed" => thread_table(&rows, clock, Some("until")),
        "read_thread" => read_text(v, clock),
        "list_attachments" => {
            if rows.is_empty() {
                return "No attachments.\n".into();
            }
            let mut out = String::new();
            let twin = |r: &Value| rows.iter().filter(|x| x["messageId"] == r["messageId"] && x["filename"] == r["filename"]).count() > 1;
            for r in &rows {
                let date = iso_ms(&r["date"]).map(|ms| clock.short(ms)).unwrap_or_default();
                let acct = if s(&r["account"]).is_empty() { String::new() } else { format!("{}  ", s(&r["account"])) };
                out.push_str(&format!(
                    "{} {:<10}  {:>8}  {}  {acct}{}  {}\n",
                    if r["cached"] == true { "✓" } else { " " },
                    date,
                    size(r["size"].as_i64().unwrap_or(0)),
                    cut(&name_of(s(&r["from"])), 18),
                    s(&r["messageId"]),
                    s(&r["filename"]),
                ));
                if twin(r) {
                    out.push_str(&format!("             two files have this name: --attachment-id {}\n", s(&r["attachmentId"])));
                }
            }
            out.push_str(&format!("\n{} attachment{}. ✓ = already on this Mac.\nSave one: mailview save <account> <message_id> --filename '<file name>'\n", rows.len(), if rows.len() == 1 { "" } else { "s" }));
            out
        }
        "save_attachment" => format!("Saved {} ({}).\n", s(&v["path"]), size(v["bytes"].as_i64().unwrap_or(0))),
        "list_events" => {
            let mut out = String::new();
            let evs = v["events"].as_array().cloned().unwrap_or_default();
            for e in &evs {
                let when = match e["start"].as_i64() {
                    Some(ms) => clock.long(ms),
                    None => format!("{} all day", s(&e["startDate"])),
                };
                let mins = match (e["start"].as_i64(), e["end"].as_i64()) {
                    (Some(a), Some(b)) => format!("{}m", (b - a) / 60_000),
                    _ => String::new(),
                };
                let reply = match s(&e["myResponse"]) {
                    "accepted" | "organizer" | "" => String::new(),
                    r => format!("  [{r}]"),
                };
                out.push_str(&format!("{:<16} {:>5}  {}{}{}\n", when, mins, s(&e["summary"]), reply, if e["meet"].is_string() { "  (Meet)" } else { "" }));
            }
            if evs.is_empty() {
                out.push_str("No events.\n");
            }
            let off: Vec<&str> = v["off"].as_array().into_iter().flatten().filter_map(|x| x.as_str()).collect();
            if !off.is_empty() {
                out.push_str(&format!("Calendar is off for: {}\n", off.join(", ")));
            }
            for e in v["errors"].as_array().into_iter().flatten() {
                out.push_str(&format!("Error for {}: {}\n", s(&e["account"]), s(&e["error"])));
            }
            out
        }
        "list_scheduled" => {
            if rows.is_empty() {
                return "Nothing is scheduled.\n".into();
            }
            rows.iter()
                .map(|r| {
                    let when = iso_ms(&r["send_at"]).map(|ms| clock.long(ms)).unwrap_or_default();
                    let here = if r["local"] == true { "  (this Mac)" } else { "" };
                    format!("{when}  {}  to {}  {}{here}\n", s(&r["account"]), s(&r["to"]), s(&r["subject"]))
                })
                .collect()
        }
        "update_thread" | "snooze" | "unsnooze" | "open_in_app" => {
            let what = match tool {
                "snooze" => format!("Snoozed until {}.", iso_ms(&v["until"]).map(|ms| clock.long(ms)).unwrap_or_default()),
                "unsnooze" => "Back in the inbox.".into(),
                "open_in_app" => "Shown in Mailview.".into(),
                _ => match s(&args["action"]) {
                    "block" => format!("Blocked {}.", s(&v["blocked"])),
                    a => format!("Done: {}.", a.replace('_', " ")),
                },
            };
            format!("{what}\n")
        }
        "thread_notify" => thread_notify_text(v),
        "create_draft" if v["openedInMailview"] == false => "Saved in Gmail drafts. Nothing was sent.\n".into(),
        "create_draft" => "Saved in Gmail drafts. Review it in Mailview. Nothing was sent.\n".into(),
        "create_event_draft" => "Proposed in Mailview. Review the guests before sending.\n".into(),
        _ => format!("{}\n", serde_json::to_string_pretty(v).unwrap_or_default()),
    }
}

fn thread_notify_text(v: &Value) -> String {
    let mut out = match s(&v["mode"]) {
        "watch" => "Watching: every new message in this conversation gives a notice.".to_string(),
        "silence" => "Silenced: no notices for this conversation. New mail still lands in the inbox.".to_string(),
        _ => "Notifications for this conversation follow Settings again (VIPs or all).".to_string(),
    };
    out.push('\n');
    let h = &v["host"];
    if h.is_object() {
        if h["ok"] == json!(true) {
            out.push_str(&format!("Set on this Mac and on {}.\n", s(&h["name"])));
        } else {
            out.push_str(&format!("Set on this Mac only. {} did not get it: {}\n", s(&h["name"]), s(&h["error"])));
        }
    }
    out
}

fn read_text(v: &Value, clock: Clock) -> String {
    let mut out = String::new();
    let msgs = v["messages"].as_array().cloned().unwrap_or_default();
    if let Some(first) = msgs.first() {
        out.push_str(&format!("{}\n", s(&first["subject"])));
    }
    for m in &msgs {
        out.push_str(&format!("\n──────── {}\n", iso_ms(&m["date"]).map(|ms| clock.long(ms)).unwrap_or_default()));
        for (k, label) in [("from", "From"), ("to", "To"), ("cc", "Cc")] {
            if !s(&m[k]).is_empty() {
                out.push_str(&format!("{label}: {}\n", s(&m[k])));
            }
        }
        out.push('\n');
        out.push_str(s(&m["text"]).trim_end());
        out.push('\n');
        let atts = m["attachments"].as_array().cloned().unwrap_or_default();
        if !atts.is_empty() {
            out.push('\n');
            for a in &atts {
                out.push_str(&format!("📎 {} ({})  message_id {}\n", s(&a["filename"]), size(a["size"].as_i64().unwrap_or(0)), s(&a["messageId"])));
                if atts.iter().filter(|x| x["filename"] == a["filename"]).count() > 1 {
                    out.push_str(&format!("   two files have this name: --attachment-id {}\n", s(&a["attachmentId"])));
                }
            }
        }
    }
    if msgs.iter().any(|m| m["attachments"].as_array().is_some_and(|a| !a.is_empty())) {
        out.push_str(&format!("\nSave one: mailview save {} <message_id> --filename '<file name>'\n", s(&v["account"])));
    }
    out
}

// ---------- help ----------

fn usage(c: &Cmd) -> String {
    let (ps, t) = params(c);
    let order = positional(c, &ps, &t);
    let mut u = format!("mailview {}", c.name);
    for k in &order {
        let p = ps.iter().find(|p| &p.key == k);
        let req = p.is_some_and(|p| p.required);
        let dots = if greedy(k) && order.last() == Some(k) { "…" } else { "" };
        u.push_str(&if req { format!(" <{k}{dots}>") } else { format!(" [{k}{dots}]") });
    }
    if ps.iter().any(|p| !order.contains(&p.key)) {
        u.push_str(" [options]");
    }
    u
}

/// A shortcut (for example `done`) spelled as the full command it stands for.
fn same_as(c: &Cmd) -> Option<String> {
    if c.preset.is_empty() {
        return None;
    }
    let base = CMDS.iter().find(|x| x.tool == c.tool && x.preset.is_empty())?;
    let t = schema(c.tool)?;
    let words: Vec<String> = t["inputSchema"]["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|k| k.as_str())
        .map(|k| c.preset.iter().find(|(p, _)| *p == k).map(|(_, v)| v.to_string()).unwrap_or_else(|| format!("<{k}>")))
        .collect();
    Some(format!("mailview {} {}", base.name, words.join(" ")))
}

fn cmd_help(c: &Cmd) -> String {
    let (ps, t) = params(c);
    let order = positional(c, &ps, &t);
    let mut out = format!("{}\n\nUsage: {}\n", c.summary, usage(c));
    let desc = agent_names(&s(&t["description"]).replace(&format!(" {}", crate::mcp::UNTRUSTED), ""));
    if !desc.is_empty() {
        out.push_str(&format!("\n{}\n", wrap(&desc, 78, "")));
    }
    if let Some(same) = same_as(c) {
        out.push_str(&format!("\nSame as: {same}\n"));
    }
    let arg_line = |p: &Param, left: String| {
        let mut d = if p.desc.is_empty() && p.key == "account" { "Account email, or a part of it.".to_string() } else { agent_names(&p.desc) };
        if !p.choices.is_empty() {
            d = format!("{} One of: {}.", d, p.choices.join(", ")).trim().to_string();
        }
        if p.kind == "array" {
            d = format!("{d} Give the option once for each file.").trim().to_string();
        }
        if let Some(def) = &p.default {
            d = format!("{d} Default: {}.", def.as_str().map(String::from).unwrap_or_else(|| def.to_string())).trim().to_string();
        }
        if d.is_empty() {
            format!("  {left}\n")
        } else if left.len() > 24 {
            format!("  {left}\n{}\n", wrap(&d, 78, &" ".repeat(28)))
        } else {
            format!("  {left:<24}  {}\n", wrap(&d, 50, &" ".repeat(28)).trim_start())
        }
    };
    let pos: Vec<&Param> = order.iter().filter_map(|k| ps.iter().find(|p| &p.key == k)).collect();
    if !pos.is_empty() {
        out.push_str("\nArguments:\n");
        for p in &pos {
            out.push_str(&arg_line(p, format!("<{}>", p.key)));
        }
    }
    out.push_str("\nOptions:\n");
    for p in ps.iter().filter(|p| !order.contains(&p.key)) {
        let short = match p.key.as_str() {
            "limit" => "-n, ",
            "account" => "-a, ",
            _ => "",
        };
        let left = match p.kind.as_str() {
            "boolean" => format!("{short}{}", flag(&p.key)),
            "integer" | "number" => format!("{short}{} <n>", flag(&p.key)),
            "array" => format!("{short}{} <path>", flag(&p.key)),
            _ => format!("{short}{} <{}>", flag(&p.key), p.key),
        };
        out.push_str(&arg_line(p, left));
    }
    out.push_str(&format!("  {:<24}  Print the raw JSON answer.\n", "--json"));
    out.push_str(&format!("  {:<24}  Show this help.\n", "-h, --help"));
    if ps.iter().any(|p| p.key == "account") {
        out.push_str("\nAn account can be a part of its address, for example \"accounts\" or \"work\".\n");
    }
    if !c.aliases.is_empty() {
        out.push_str(&format!("\nOther names: {}\n", c.aliases.join(", ")));
    }
    if !c.examples.is_empty() {
        out.push_str("\nExamples:\n");
        for e in c.examples {
            out.push_str(&format!("  {e}\n"));
        }
    }
    out
}

/// Tool descriptions are written for agents: name the CLI commands instead of the tools.
fn agent_names(text: &str) -> String {
    let mut t = text.to_string();
    let mut tools: Vec<&Cmd> = CMDS.iter().filter(|c| c.preset.is_empty()).collect();
    tools.sort_by_key(|c| std::cmp::Reverse(c.tool.len()));
    for c in tools {
        t = t.replace(c.tool, &format!("`mailview {}`", c.name));
    }
    t
}

fn wrap(text: &str, width: usize, indent: &str) -> String {
    let mut lines = vec![];
    let mut line = String::new();
    for w in text.split_whitespace() {
        if !line.is_empty() && line.chars().count() + 1 + w.chars().count() > width {
            lines.push(format!("{indent}{line}"));
            line.clear();
        }
        if !line.is_empty() {
            line.push(' ');
        }
        line.push_str(w);
    }
    if !line.is_empty() {
        lines.push(format!("{indent}{line}"));
    }
    lines.join("\n")
}

fn overview() -> String {
    let mut out = format!(
        "Mailview {}: Gmail from the command line.\n\n\
         Usage: mailview <command> [arguments] [options]\n\
         With no command, mailview opens the app.\n",
        env!("CARGO_PKG_VERSION")
    );
    let tools = crate::mcp::tools();
    let mut groups: Vec<&str> = GROUPS.to_vec();
    // A new agent tool without a CMDS entry still shows, under "Other".
    let other: Vec<String> = tools
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t["name"].as_str())
        .filter(|n| !CMDS.iter().any(|c| c.tool == *n))
        .map(String::from)
        .collect();
    if !other.is_empty() {
        groups.push("Other");
    }
    for g in groups {
        out.push_str(&format!("\n{g}:\n"));
        for c in CMDS.iter().filter(|c| c.group == g) {
            out.push_str(&format!("  {:<14}  {}\n", c.name, c.summary));
        }
        if g == "Other" {
            for n in &other {
                out.push_str(&format!("  {:<14}  (agent tool {n})\n", n.replace('_', "-")));
            }
        }
    }
    out.push_str("\nApp:\n");
    for (n, d) in APP_CMDS {
        out.push_str(&format!("  {n:<18}  {d}\n"));
    }
    out.push_str(
        "\nOptions for every mail command:\n  --json              Print the raw JSON answer.\n  -h, --help          Help for that command.\n\n\
         Examples:\n  mailview list\n  mailview list starred --account work\n  mailview search from:alex invoice\n  mailview read accounts <thread_id>\n  mailview attachments --account accounts invoice newer_than:30d\n\n\
         Run `mailview help <command>` for its arguments and options.\n\
         Mailview cannot send mail or invites: drafts open in the app for you to send.\n",
    );
    out
}

fn app_help(name: &str) -> i32 {
    let text = match name {
        "serve" => "Run Mailview without opening a window.\n\nUsage: mailview serve [--standby]\n\nSet up Google in the desktop app first, then stop the app completely.\nSync, queued sends, paired devices and agent tools keep working until you press Ctrl+C.\nThe macOS Background agent uses --standby to wait until the app exits.\n",
        "standby" => "Keep phone mail running after logout on the host Mac.\n\nUsage: mailview standby on|off|status\n\nAfter a restart, unlock the disk and sign in first. On Linux use a systemd user service with `mailview serve` and enable lingering.\n",
        "pair" => "Print a pairing code for another device.\n\nUsage: mailview pair\n\nRun it on the host Mac while Mailview runs. The code is 6 digits, one use, valid 5 minutes.\nOn the other Mac run: mailview link <url> <code>\n",
        "link" => "Pair this Mac with the host Mac.\n\nUsage: mailview link <url> <code>\n\nArguments:\n  <url>    The host Mac's tailnet address, for example https://host.example.ts.net:7443\n  <code>   The 6-digit code from `mailview pair` on the host Mac.\n\nWorks over ssh: the running app writes the device key to the keychain.\n",
        "selftest" => "Run a self-test in the running app and print the result.\n\nUsage: mailview selftest '<json>'\n\nTests: notify, send, queue, drafts, calendar, event.\nExample: mailview selftest '{\"test\":\"notify\"}'\n",
        "mcp" => "Run the MCP bridge (stdin/stdout) for Claude and other agents.\n\nUsage: mailview mcp\n\nAdd it to Claude Code: claude mcp add mailview -- mailview mcp\nIt starts Mailview in the background if it is not running.\n",
        "completions" => "Print a shell completion script.\n\nUsage: mailview completions zsh\n\nInstall: mailview completions zsh > ~/.zfunc/_mailview\nThen in ~/.zshrc: fpath=(~/.zfunc $fpath); autoload -Uz compinit; compinit\n",
        "build" => "Build Mailview from the repo and install it in ~/Applications.\n\nUsage: mailview build\n\nOnly the shell wrapper (bin/mailview in the repo) has this command.\nTo install on both Macs use scripts/install.sh.\n",
        "version" => "Show the version.\n\nUsage: mailview version  (or --version, -V)\n",
        "help" => "Show help.\n\nUsage: mailview help [command]\n",
        "tools" => "Print the agent tool list (JSON schema) that the commands come from.\n\nUsage: mailview tools\n",
        _ => return EXIT_USAGE,
    };
    print!("{text}");
    EXIT_OK
}

fn help(topic: Option<&str>) -> i32 {
    let Some(t) = topic else {
        print!("{}", overview());
        return EXIT_OK;
    };
    if let Some(c) = find(t) {
        print!("{}", cmd_help(c));
        return EXIT_OK;
    }
    if app_help(t) == EXIT_OK {
        return EXIT_OK;
    }
    eprintln!("mailview help: no command \"{}\".", crate::mcp::display_safe(t, false));
    if let Some(s) = suggest(t) {
        eprintln!("Did you mean: mailview help {s}");
    }
    EXIT_USAGE
}

fn completions(shell: Option<&str>) -> i32 {
    if shell != Some("zsh") {
        eprintln!("Usage: mailview completions zsh");
        return EXIT_USAGE;
    }
    print!("{}", zsh());
    EXIT_OK
}

fn zsh() -> String {
    let q = |s: &str| s.replace('\'', "'\\''").replace(':', "\\:");
    let mut cmds = vec![];
    for c in CMDS {
        cmds.push(format!("    '{}:{}'", c.name, q(c.summary)));
    }
    for (n, d) in APP_CMDS {
        let n = n.split_whitespace().next().unwrap_or(n);
        cmds.push(format!("    '{n}:{}'", q(d)));
    }
    let mut cases = String::new();
    for c in CMDS {
        let (ps, _) = params(c);
        let mut flags: Vec<String> = ps.iter().map(|p| {
            let f = flag(&p.key);
            let d = q(p.desc.split(". ").next().unwrap_or(""));
            match p.kind.as_str() {
                "boolean" => format!("'{f}[{d}]'"),
                _ if !p.choices.is_empty() => format!("'{f}=[{d}]:{}:({})'", p.key, p.choices.join(" ")),
                _ => format!("'{f}=[{d}]:{}:'", p.key),
            }
        }).collect();
        flags.push("'--json[Print the raw JSON answer]'".into());
        flags.push("'(-h --help)'{-h,--help}'[Show help]'".into());
        let names: Vec<&str> = std::iter::once(c.name).chain(c.aliases.iter().copied()).collect();
        cases.push_str(&format!("      {})\n        _arguments {} '*:arg:' ;;\n", names.join("|"), flags.join(" ")));
    }
    format!(
        "#compdef mailview\n# Made by `mailview completions zsh`.\n\n_mailview() {{\n  local -a cmds\n  cmds=(\n{}\n  )\n  if (( CURRENT == 2 )); then\n    _describe 'command' cmds\n    return\n  fi\n  local cmd=$words[2]\n  shift words; (( CURRENT-- ))\n  case $cmd in\n{}      help) _describe 'command' cmds ;;\n      completions) _values 'shell' zsh ;;\n  esac\n}}\n\n_mailview \"$@\"\n",
        cmds.join("\n"),
        cases
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(s: &str) -> Vec<&str> {
        s.split(' ').filter(|x| !x.is_empty()).collect()
    }

    #[test]
    fn every_tool_has_a_command_and_every_command_a_tool() {
        let tools = crate::mcp::tools();
        for t in tools.as_array().unwrap() {
            let n = t["name"].as_str().unwrap();
            assert!(CMDS.iter().any(|c| c.tool == n), "no CLI command for tool {n}");
            assert!(find(&n.replace('_', "-")).is_some(), "tool name {n} does not resolve");
        }
        for c in CMDS {
            assert!(schema(c.tool).is_some(), "{} points at a missing tool {}", c.name, c.tool);
            assert!(GROUPS.contains(&c.group), "{} has an unknown group", c.name);
            for (k, _) in c.preset {
                assert!(schema(c.tool).unwrap()["inputSchema"]["properties"].get(*k).is_some(), "{}: preset {k}", c.name);
            }
        }
    }

    #[test]
    fn names_and_aliases_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for c in CMDS {
            for n in std::iter::once(c.name).chain(c.aliases.iter().copied()) {
                assert!(seen.insert(n), "{n} is used twice");
            }
        }
        for (n, _) in APP_CMDS {
            let n = n.split_whitespace().next().unwrap();
            assert!(!seen.contains(n), "{n} clashes with an app command");
        }
    }

    #[test]
    fn no_command_opens_the_app() {
        assert_eq!(main(&[]), None);
        assert_eq!(main(&["--background".into()]), None);
        assert_eq!(main(&["-psn_0_12345".into()]), None);
    }

    #[test]
    fn unknown_command_is_a_usage_error() {
        assert_eq!(main(&["lsit".into()]), Some(EXIT_USAGE));
        assert_eq!(suggest("lsit"), Some("list"));
        assert_eq!(suggest("serch"), Some("search"));
        assert_eq!(suggest("zzzzzzzz"), None);
    }

    #[test]
    fn help_works_for_every_command() {
        assert_eq!(main(&["--help".into()]), Some(EXIT_OK));
        for c in CMDS {
            assert_eq!(help(Some(c.name)), EXIT_OK);
            let h = cmd_help(c);
            assert!(h.contains(&format!("mailview {}", c.name)), "{h}");
            assert!(!h.contains(crate::mcp::UNTRUSTED), "help shows the agent note");
            assert_eq!(run(c, &["--help"]), EXIT_OK);
        }
        for a in ["serve", "standby", "pair", "link", "mcp", "selftest", "completions", "build", "version", "help", "tools"] {
            assert_eq!(help(Some(a)), EXIT_OK, "{a}");
        }
        assert_eq!(help(Some("nope")), EXIT_USAGE);
    }

    #[test]
    fn positional_and_flags() {
        let p = parse(find("read").unwrap(), &w("accounts 19abc")).unwrap();
        assert_eq!(p.args["account"], "accounts");
        assert_eq!(p.args["thread_id"], "19abc");

        let p = parse(find("list").unwrap(), &w("starred -n 5 --unread-only --json")).unwrap();
        assert_eq!(p.args["view"], "starred");
        assert_eq!(p.args["limit"], 5);
        assert_eq!(p.args["unread_only"], true);
        assert!(p.json);

        let p = parse(find("list").unwrap(), &w("--limit=3 --no-unread-only -a work")).unwrap();
        assert_eq!(p.args["limit"], 3);
        assert_eq!(p.args["unread_only"], false);
        assert_eq!(p.args["account"], "work");
        assert!(p.args.get("view").is_none());

        // The query takes every loose word.
        let p = parse(find("search").unwrap(), &w("from:alex invoice --gmail")).unwrap();
        assert_eq!(p.args["query"], "from:alex invoice");
        assert_eq!(p.args["gmail"], true);

        let p = parse(find("done").unwrap(), &w("accounts 19abc")).unwrap();
        assert_eq!(p.args["action"], "done");

        let p = parse(find("label").unwrap(), &w("accounts 19abc Receipts")).unwrap();
        assert_eq!(p.args["action"], "add_label");
        assert_eq!(p.args["label"], "Receipts");

        let p = parse(find("update-thread").unwrap(), &w("accounts 19abc star")).unwrap();
        assert_eq!(p.args["action"], "star");

        // Watch and silence take only the thread id; the account is optional.
        let p = parse(find("watch").unwrap(), &w("19abc")).unwrap();
        assert_eq!(p.args["mode"], "watch");
        assert_eq!(p.args["thread_id"], "19abc");
        assert!(p.args.get("account").is_none());
        let p = parse(find("silence").unwrap(), &w("19abc -a work")).unwrap();
        assert_eq!(p.args["mode"], "silence");
        assert_eq!(p.args["account"], "work");
        let p = parse(find("unwatch").unwrap(), &w("19abc accounts")).unwrap();
        assert_eq!(p.args["mode"], "default");
        assert_eq!(p.args["account"], "accounts");
        let p = parse(find("thread-notify").unwrap(), &w("19abc silence")).unwrap();
        assert_eq!(p.args["mode"], "silence");
        assert!(parse(find("thread-notify").unwrap(), &w("19abc loud")).unwrap_err().contains("one of: watch, silence, default"));
        assert!(parse(find("watch").unwrap(), &w("")).unwrap_err().contains("missing <thread_id>"));

        let p = parse(find("draft").unwrap(), &w("me@example.com --attachments /a.pdf --attachments /b.pdf Thanks for this")).unwrap();
        assert_eq!(p.args["body"], "Thanks for this");
        assert_eq!(p.args["attachments"], json!(["/a.pdf", "/b.pdf"]));

        // Underscore names work too, and `--` ends the options.
        let p = parse(find("list_threads").unwrap(), &w("--unread_only")).unwrap();
        assert_eq!(p.args["unread_only"], true);
        let p = parse(find("search").unwrap(), &w("-- -draft")).unwrap();
        assert_eq!(p.args["query"], "-draft");
    }

    #[test]
    fn bad_input_is_explained() {
        let e = |cmd: &str, s: &str| parse(find(cmd).unwrap(), &w(s)).unwrap_err();
        assert!(e("read", "accounts").contains("missing <thread_id>"));
        assert!(e("list", "--bogus").contains("unknown option --bogus"));
        assert!(e("list", "-n x").contains("whole number"));
        assert!(e("list", "inbox extra").contains("too many arguments"));
        assert!(e("update-thread", "a b explode").contains("one of: done"));
        assert!(e("list", "--limit").contains("needs a value"));
        assert!(e("events", "--days inf").contains("takes a number"));
        assert!(e("events", "--days 1e309").contains("takes a number"));
        // --help skips the checks.
        assert!(parse(find("read").unwrap(), &w("--help")).unwrap().help);
        // A Gmail minus word is a word, not an option.
        let p = parse(find("search").unwrap(), &w("invoice -unsubscribe")).unwrap();
        assert_eq!(p.args["query"], "invoice -unsubscribe");
        let p = parse(find("attachments").unwrap(), &w("-filename:png -n 3")).unwrap();
        assert_eq!(p.args["query"], "-filename:png");
        assert_eq!(p.args["limit"], 3);
        // A greedy argument that is not last takes one word.
        let p = parse(find("event-draft").unwrap(), &w("me@example.com Call 2026-12-08T10:00")).unwrap();
        assert_eq!(p.args["title"], "Call");
        assert_eq!(p.args["start"], "2026-12-08T10:00");
        assert!(usage(find("event-draft").unwrap()).contains("<title> <start>"));
    }

    #[test]
    fn account_shortcuts() {
        let list = vec!["work@example.com".to_string(), "accounts@example.org".to_string(), "alex@example.org".to_string()];
        assert_eq!(pick_account("accounts", &list).unwrap(), "accounts@example.org");
        assert_eq!(pick_account("work", &list).unwrap(), "work@example.com");
        assert!(pick_account("example.org", &list).unwrap_err().contains("more than one"));
        assert!(pick_account("zzz", &list).unwrap_err().contains("no account"));
    }

    #[test]
    fn tables_read_well() {
        // 2026-12-03 15:00 UTC, clock at UTC-6.
        let clock = Clock { now_ms: 1_796_310_000_000, offset_ms: -6 * 3_600_000 };
        let rows = json!([
            { "account": "a@example.com", "thread_id": "t1", "from": "\"Ann Lee\" <ann@example.com>", "subject": "Invoice 12", "date": "2026-12-03T14:00:00Z", "messages": 2, "unread": true, "starred": false },
            { "account": "a@example.com", "thread_id": "t2", "from": "bob@example.com", "subject": "Old", "date": "2025-01-05T14:00:00Z", "messages": 1, "unread": false, "starred": true }
        ]);
        let t = show("list_threads", &rows, &json!({}), clock);
        assert!(t.contains("● ") && t.contains("08:00") && t.contains("Ann Lee") && t.contains("Invoice 12 (2)") && t.contains("t1"), "{t}");
        assert!(t.contains(" ★") && t.contains("2025-01-05") && t.contains("bob@example.com"), "{t}");
        assert!(t.contains("mailview read a@example.com <thread_id>"), "{t}");
        assert!(!t.contains("t1  a@example.com"), "one account: no account column\n{t}");
        assert_eq!(show("list_threads", &json!([]), &json!({}), clock), "No conversations.\n");
        assert_eq!(show("list_accounts", &json!(["a@example.com", "b@example.org"]), &json!({}), clock), "a@example.com\nb@example.org\n");
        assert_eq!(show("update_thread", &json!({"ok": true}), &json!({"action": "add_label"}), clock), "Done: add label.\n");
        assert!(show("thread_notify", &json!({"mode": "watch"}), &json!({}), clock).starts_with("Watching"));
        let t = show("thread_notify", &json!({"mode": "silence", "host": {"ok": false, "name": "host", "error": "Cannot reach host."}}), &json!({}), clock);
        assert!(t.contains("Silenced") && t.contains("this Mac only") && t.contains("Cannot reach host."), "{t}");
        let t = show("thread_notify", &json!({"mode": "default", "host": {"ok": true, "name": "host"}}), &json!({}), clock);
        assert!(t.contains("follow Settings") && t.contains("this Mac and on host"), "{t}");
        assert_eq!(same_as(find("done").unwrap()).unwrap(), "mailview update-thread <account> <thread_id> done");
        assert_eq!(same_as(find("watch").unwrap()).unwrap(), "mailview thread-notify <thread_id> watch");
        assert_eq!(same_as(find("read").unwrap()), None);
        let ev = json!({ "events": [{ "summary": "Call", "start": 1_796_310_000_000i64, "end": 1_796_311_800_000i64, "myResponse": "needsAction", "meet": "https://meet" }], "off": ["c@example.com"], "errors": [] });
        let e = show("list_events", &ev, &json!({}), clock);
        assert!(e.contains("Thu Dec  3 09:00") && e.contains("30m") && e.contains("Call  [needsAction]  (Meet)") && e.contains("off for: c@example.com"), "{e}");
    }

    #[test]
    fn zsh_script_lists_commands() {
        let z = zsh();
        assert!(z.starts_with("#compdef mailview"));
        for c in CMDS {
            assert!(z.contains(&format!("'{}:", c.name)), "{}", c.name);
        }
    }
}
