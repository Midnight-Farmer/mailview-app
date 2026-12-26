//! Offline spelling and grammar for the composer.
//!
//! Harper (`harper-core` 3.2.0, Apache-2.0) is pure Rust and ships its curated
//! English dictionary inside the binary. Spans from Harper are Unicode scalar
//! indexes (`Span<char>`, end exclusive). The UI walks DOM text in UTF-16 code
//! units, so every lint is converted before it leaves Rust.

use std::borrow::Cow;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use harper_core::linting::{LintGroup, LintKind, Linter, Suggestion};
use harper_core::spell::{Dictionary, FstDictionary, FuzzyMatchResult, MergedDictionary};
use harper_core::{Dialect, DictWordMetadata, Document};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::gmail::Res;
use crate::{config, App};

const MAX_BYTES: usize = 100 * 1024;
const MAX_SUGGESTIONS: usize = 5;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Lint {
    /// UTF-16 code unit index into the checked string. End is exclusive.
    pub start: usize,
    pub end: usize,
    /// "spelling", "grammar", or "style".
    pub kind: String,
    pub message: String,
    pub suggestions: Vec<String>,
}

/// Words the user added, plus names loaded for this check. Lookups are
/// case-insensitive. Harper's spell checker skips a word when the document
/// dictionary returns metadata and `contains_exact_word` is true for the
/// lowercased form, so both are implemented.
struct ExtraWords {
    words: Mutex<HashSet<String>>,
}

impl ExtraWords {
    fn new() -> Self {
        Self {
            words: Mutex::new(HashSet::new()),
        }
    }

    fn replace(&self, words: impl IntoIterator<Item = impl AsRef<str>>) {
        let set = words
            .into_iter()
            .filter_map(|w| clean_word(w.as_ref()))
            .collect();
        *self.words.lock().unwrap() = set;
    }

    fn contains_key(&self, key: &str) -> bool {
        self.words.lock().unwrap().contains(key)
    }
}

fn known_meta() -> &'static DictWordMetadata {
    static META: OnceLock<DictWordMetadata> = OnceLock::new();
    META.get_or_init(DictWordMetadata::default)
}

fn key_of(word: &[char]) -> String {
    word.iter().flat_map(|c| c.to_lowercase()).collect()
}

impl Dictionary for ExtraWords {
    fn contains_word(&self, word: &[char]) -> bool {
        self.contains_key(&key_of(word))
    }
    fn contains_word_str(&self, word: &str) -> bool {
        clean_word(word).is_some_and(|k| self.contains_key(&k))
    }
    fn contains_exact_word(&self, word: &[char]) -> bool {
        self.contains_word(word)
    }
    fn contains_exact_word_str(&self, word: &str) -> bool {
        self.contains_word_str(word)
    }
    fn fuzzy_match(
        &self,
        _word: &[char],
        _max_distance: u8,
        _max_results: usize,
    ) -> Vec<FuzzyMatchResult<'_>> {
        Vec::new()
    }
    fn fuzzy_match_str(
        &self,
        _word: &str,
        _max_distance: u8,
        _max_results: usize,
    ) -> Vec<FuzzyMatchResult<'_>> {
        Vec::new()
    }
    fn get_correct_capitalization_of(&self, _word: &[char]) -> Option<&[char]> {
        None
    }
    fn get_correct_capitalizations_of(
        &self,
        _word: &[char],
    ) -> Box<dyn Iterator<Item = &[char]> + Send + '_> {
        Box::new(std::iter::empty())
    }
    fn get_word_metadata(&self, word: &[char]) -> Option<Cow<'_, DictWordMetadata>> {
        self.contains_word(word)
            .then(|| Cow::Owned(DictWordMetadata::default()))
    }
    fn get_word_metadata_str(&self, word: &str) -> Option<Cow<'_, DictWordMetadata>> {
        self.contains_word_str(word)
            .then(|| Cow::Owned(DictWordMetadata::default()))
    }
    fn get_word_metadata_exact(&self, word: &[char]) -> Option<&DictWordMetadata> {
        self.contains_word(word).then(|| known_meta())
    }
    fn words_iter(&self) -> Box<dyn Iterator<Item = &'_ [char]> + Send + '_> {
        Box::new(std::iter::empty())
    }
    fn word_count(&self) -> usize {
        self.words.lock().unwrap().len()
    }
    fn get_word_from_id(&self, _id: &harper_core::spell::CanonicalWordId) -> Option<&[char]> {
        None
    }
    fn find_words_with_prefix(&self, _prefix: &[char]) -> Vec<Cow<'_, [char]>> {
        Vec::new()
    }
    fn find_words_with_common_prefix(&self, _word: &[char]) -> Vec<Cow<'_, [char]>> {
        Vec::new()
    }
}

struct Engine {
    linter: LintGroup,
    dict: Arc<MergedDictionary>,
    extra: Arc<ExtraWords>,
}

fn engine() -> &'static Mutex<Engine> {
    static ENGINE: OnceLock<Mutex<Engine>> = OnceLock::new();
    ENGINE.get_or_init(|| {
        let extra = Arc::new(ExtraWords::new());
        let mut merged = MergedDictionary::new();
        let curated: Arc<dyn Dictionary> = FstDictionary::curated();
        merged.add_dictionary(curated);
        merged.add_dictionary(extra.clone());
        let dict = Arc::new(merged);
        let linter = LintGroup::new_curated(dict.clone(), Dialect::American);
        Mutex::new(Engine {
            linter,
            dict,
            extra,
        })
    })
}

/// Build the linter before the first compose. Safe to call more than once.
pub fn warm() {
    let _ = engine();
}

/// UTF-16 length of the first `char_index` Unicode scalars. Past the end clamps.
pub fn utf16_offset(text: &str, char_index: usize) -> usize {
    text.chars().take(char_index).map(char::len_utf16).sum()
}

fn cap_text(text: &str) -> &str {
    if text.len() <= MAX_BYTES {
        return text;
    }
    let mut end = MAX_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn kind_of(kind: LintKind) -> &'static str {
    match kind {
        LintKind::Spelling | LintKind::Typo => "spelling",
        LintKind::Style
        | LintKind::Enhancement
        | LintKind::Readability
        | LintKind::WordChoice
        | LintKind::Regionalism
        | LintKind::Formatting => "style",
        _ => "grammar",
    }
}

fn suggestion_text(s: &Suggestion) -> Option<String> {
    match s {
        Suggestion::ReplaceWith(chars) => Some(chars.iter().collect()),
        Suggestion::Remove => Some(String::new()),
        Suggestion::InsertAfter(_) => None,
    }
}

fn to_lint(text: &str, lint: &harper_core::linting::Lint) -> Lint {
    let mut suggestions = Vec::new();
    for s in &lint.suggestions {
        let Some(t) = suggestion_text(s) else {
            continue;
        };
        if suggestions.iter().any(|have: &String| have == &t) {
            continue;
        }
        suggestions.push(t);
        if suggestions.len() == MAX_SUGGESTIONS {
            break;
        }
    }
    Lint {
        start: utf16_offset(text, lint.span.start),
        end: utf16_offset(text, lint.span.end),
        kind: kind_of(lint.lint_kind).to_string(),
        message: lint.message.clone(),
        suggestions,
    }
}

/// A dictionary token: letters, optional interior apostrophe, 2 to 64 scalars.
pub fn clean_word(word: &str) -> Option<String> {
    let t = word
        .trim()
        .trim_matches(|c: char| c == '\'' || c == '’' || c == '"');
    if t.chars().count() < 2 || t.chars().count() > 64 {
        return None;
    }
    if t.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    if !t.chars().any(|c| c.is_alphabetic()) {
        return None;
    }
    if t.chars()
        .any(|c| !(c.is_alphanumeric() || c == '\'' || c == '’' || c == '-' || c == '.'))
    {
        return None;
    }
    Some(t.to_lowercase())
}

pub fn name_parts(name: &str) -> Vec<String> {
    name.split(|c: char| !c.is_alphabetic() && c != '\'' && c != '’')
        .filter_map(clean_word)
        .collect()
}

pub fn email_locals(email: &str) -> Vec<String> {
    let local = email.split('@').next().unwrap_or("");
    let local = local.split('+').next().unwrap_or(local);
    name_parts(local)
}

pub fn tokens_from_display_name(v: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(s) = v.as_str() {
        out.extend(name_parts(s));
    } else if let Some(map) = v.as_object() {
        for val in map.values() {
            if let Some(s) = val.as_str() {
                out.extend(name_parts(s));
            }
        }
    }
    out
}

pub fn tokens_from_contacts(pairs: &[(String, String)]) -> Vec<String> {
    let mut out = Vec::new();
    for (name, email) in pairs {
        out.extend(name_parts(name));
        out.extend(email_locals(email));
    }
    out
}

fn auto_tokens(app: &App) -> Vec<String> {
    let mut words = tokens_from_display_name(&config()["displayName"]);
    for account in crate::accounts() {
        words.extend(email_locals(&account.email));
    }
    words.extend(tokens_from_contacts(&app.store.contact_pairs()));
    words
}

pub fn words_path() -> PathBuf {
    crate::data_dir().join("words.txt")
}

pub fn read_words_at(path: &Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return vec![];
    };
    raw.lines().filter_map(clean_word).collect()
}

pub fn append_word_at(path: &Path, word: &str) -> Res<()> {
    let word = clean_word(word).ok_or("Type a word to add.")?;
    let mut words = read_words_at(path);
    if !words.iter().any(|w| w == &word) {
        words.push(word);
    }
    let body = words.join("\n") + "\n";
    crate::extras::write_private(path, body.as_bytes())
}

fn utf16_slice(text: &str, start: usize, end: usize) -> Option<String> {
    if end < start {
        return None;
    }
    let mut u16 = 0usize;
    let mut out = String::new();
    for c in text.chars() {
        if u16 >= end {
            break;
        }
        if u16 >= start {
            out.push(c);
        }
        u16 += c.len_utf16();
    }
    if start > u16 {
        return None;
    }
    Some(out)
}

fn drop_ignored(text: &str, lints: Vec<Lint>, extra: &ExtraWords) -> Vec<Lint> {
    lints
        .into_iter()
        .filter(|l| {
            if l.kind != "spelling" {
                return true;
            }
            match utf16_slice(text, l.start, l.end)
                .as_deref()
                .and_then(clean_word)
            {
                Some(word) => !extra.contains_key(&word),
                None => true,
            }
        })
        .collect()
}

impl Engine {
    fn lint(&mut self, text: &str) -> Vec<Lint> {
        let text = cap_text(text);
        let document = Document::new_plain_english(text, self.dict.as_ref());
        let raw = self.linter.lint(&document);
        let lints = raw.iter().map(|l| to_lint(text, l)).collect();
        drop_ignored(text, lints, &self.extra)
    }
}

/// Check `text` with the given extra words and no contact list. Tests use this.
#[cfg(test)]
pub fn lint_with(text: &str, words: &[&str]) -> Vec<Lint> {
    let eng = engine();
    let mut guard = eng.lock().unwrap();
    guard.extra.replace(words.iter().copied());
    guard.lint(text)
}

/// Check composer text. Loads words.txt and, cheaply, contact and account names.
pub fn lint(app: &App, text: &str) -> Vec<Lint> {
    let mut words = read_words_at(&words_path());
    words.extend(auto_tokens(app));
    let eng = engine();
    let mut guard = eng.lock().unwrap();
    guard.extra.replace(words);
    guard.lint(text)
}

pub fn ignore_word(word: &str) -> Res<()> {
    append_word_at(&words_path(), word)
}

/// Lint time for `text` after the linter already exists. Returns milliseconds.
#[cfg(test)]
pub fn lint_ms(text: &str) -> f64 {
    let eng = engine();
    let mut guard = eng.lock().unwrap();
    guard.extra.replace(std::iter::empty::<&str>());
    let started = Instant::now();
    let _ = guard.lint(text);
    started.elapsed().as_secs_f64() * 1000.0
}

/// Async on a worker thread: a plain Tauri command runs on the main thread, and the first check
/// can wait seconds for the dictionary to load. The window must not freeze for that.
#[tauri::command]
pub async fn check_text(app: State<'_, Arc<App>>, text: String) -> Res<Vec<Lint>> {
    let app = app.inner().clone();
    tauri::async_runtime::spawn_blocking(move || lint(&app, &text)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn grammar_ignore_word(word: String) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || ignore_word(&word)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_offsets_emoji_and_accents() {
        // 👋 is one scalar and two UTF-16 units. é and the combining acute are BMP.
        let t = "a👋é";
        assert_eq!(t.chars().count(), 3);
        assert_eq!(utf16_offset(t, 0), 0);
        assert_eq!(utf16_offset(t, 1), 1);
        assert_eq!(utf16_offset(t, 2), 3);
        assert_eq!(utf16_offset(t, 3), 4);
        assert_eq!(utf16_offset(t, 99), 4);

        let accented = "café";
        assert_eq!(utf16_offset(accented, 3), 3);
        assert_eq!(utf16_offset(accented, 4), 4);
        let combining = "cafe\u{0301}";
        assert_eq!(combining.chars().count(), 5);
        assert_eq!(utf16_offset(combining, 4), 4);
        assert_eq!(utf16_offset(combining, 5), 5);

        // A lint that starts after the emoji must not land on the emoji's second unit.
        let hello = "hi 👋 there";
        let start = utf16_offset(hello, hello.chars().position(|c| c == 't').unwrap());
        assert_eq!(start, 6);
        assert_eq!(
            &hello.encode_utf16().skip(start).take(5).collect::<Vec<_>>(),
            &"there".encode_utf16().collect::<Vec<_>>()
        );
    }

    #[test]
    fn flags_a_misspelling() {
        let text = "Please recieve the notes.";
        let lints = lint_with(text, &[]);
        let hit = lints
            .iter()
            .find(|l| utf16_slice(text, l.start, l.end).as_deref() == Some("recieve"));
        let hit = hit.unwrap_or_else(|| panic!("no lint on recieve: {lints:?}"));
        assert_eq!(hit.kind, "spelling");
        assert!(hit
            .suggestions
            .iter()
            .any(|s| s.eq_ignore_ascii_case("receive")));
        assert!(hit.suggestions.len() <= MAX_SUGGESTIONS);
    }

    #[test]
    fn flags_an_test() {
        let text = "This is an test.";
        let lints = lint_with(text, &[]);
        let hit = lints.iter().find(|l| {
            l.kind == "grammar"
                && utf16_slice(text, l.start, l.end).is_some_and(|s| s.contains("an"))
        });
        assert!(
            hit.is_some(),
            "expected a grammar lint on 'an test', got {lints:?}"
        );
    }

    #[test]
    fn flags_their_is() {
        let text = "Their is a problem with the draft.";
        let lints = lint_with(text, &[]);
        let hit = lints.iter().find(|l| {
            l.kind != "spelling"
                && utf16_slice(text, l.start, l.end)
                    .is_some_and(|s| s.to_lowercase().contains("their"))
        });
        assert!(
            hit.is_some(),
            "expected a grammar lint on 'their is', got {lints:?}"
        );
    }

    #[test]
    fn ignore_word_is_not_flagged() {
        let text = "Ask Zzxqvwort today.";
        let before = lint_with(text, &[]);
        assert!(
            before
                .iter()
                .any(|l| utf16_slice(text, l.start, l.end).as_deref() == Some("Zzxqvwort")),
            "Zzxqvwort should be flagged before ignore: {before:?}"
        );
        let after = lint_with(text, &["Zzxqvwort"]);
        assert!(
            after
                .iter()
                .all(|l| utf16_slice(text, l.start, l.end).as_deref() != Some("Zzxqvwort")),
            "ignored word still flagged: {after:?}"
        );
    }

    #[test]
    fn words_file_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "mv-grammar-words-{}-{}",
            std::process::id(),
            line!()
        ));
        let path = dir.join("words.txt");
        append_word_at(&path, "Zzxqvwort").unwrap();
        append_word_at(&path, "zzxqvwort").unwrap();
        append_word_at(&path, "not a word").unwrap_err();
        let words = read_words_at(&path);
        assert_eq!(words, vec!["zzxqvwort".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn name_and_email_tokens() {
        assert!(name_parts("Ada Lovelace").iter().any(|w| w == "ada"));
        assert!(name_parts("Ada Lovelace").iter().any(|w| w == "lovelace"));
        assert!(email_locals("ada.lovelace+tag@example.com")
            .iter()
            .any(|w| w == "ada"));
        assert!(email_locals("ada.lovelace+tag@example.com")
            .iter()
            .any(|w| w == "lovelace"));
        let map = serde_json::json!({ "a@x.com": "Grace Hopper" });
        let parts = tokens_from_display_name(&map);
        assert!(parts.iter().any(|w| w == "grace") && parts.iter().any(|w| w == "hopper"));
    }

    #[test]
    fn contact_query_feeds_the_dictionary() {
        let dir = std::env::temp_dir().join(format!("mv-grammar-store-{}", std::process::id()));
        let store = crate::store::Store::open(&dir.join("cache.db")).unwrap();
        store.add_contacts(
            &[("Ada Lovelace".into(), "ada.lovelace@example.com".into())],
            1,
        );
        let words = tokens_from_contacts(&store.contact_pairs());
        assert!(words.iter().any(|w| w == "ada"));
        assert!(words.iter().any(|w| w == "lovelace"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn caps_input_at_100kb() {
        let big = "a".repeat(MAX_BYTES + 50);
        let capped = cap_text(&big);
        assert!(capped.len() <= MAX_BYTES);
        assert!(capped.is_char_boundary(capped.len()));
        let emoji = format!("{}👋", "b".repeat(MAX_BYTES - 1));
        let capped = cap_text(&emoji);
        assert!(capped.len() <= MAX_BYTES);
        assert!(capped.is_char_boundary(capped.len()));
    }

    #[test]
    fn two_thousand_words_under_target() {
        let sentence = "Please review the notes and tell me if Thursday still works for the team. ";
        let words = sentence.split_whitespace().count();
        let text = sentence.repeat(2000usize.div_ceil(words));
        assert!(text.split_whitespace().count() >= 2000);
        // First call pays for rule caches. The number we report is the next call.
        let _ = lint_ms(&text);
        let ms = lint_ms(&text);
        eprintln!(
            "harper lint {ms:.1} ms for {} words",
            text.split_whitespace().count()
        );
        // `cargo test` is unoptimized. The 50 ms target is the release binary
        // (opt-level 3, thin LTO), measured separately. Debug only has to finish.
        let bound = if cfg!(debug_assertions) { 2000.0 } else { 50.0 };
        assert!(ms < bound, "lint took {ms:.1} ms, bound is {bound}");
    }
}
