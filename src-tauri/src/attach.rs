//! Save a mail attachment to a folder on this Mac.
//!
//! The filename and the folder both come from untrusted input (the mail, or the
//! agent). A name is one path component. A folder must canonicalize to a path
//! inside $HOME, and not into Library, a hidden folder, or a symlink that leaves home.

use base64::Engine;
use std::path::{Component, Path, PathBuf};

/// Decoded attachment cap. Gmail is the store; we do not keep a copy past this.
pub const MAX_BYTES: usize = 50 * 1024 * 1024;
/// One path component, under NAME_MAX (255) on macOS and Linux.
const MAX_NAME: usize = 200;

pub fn too_big() -> String {
    "That attachment is over 50 MB. Mailview will not save it.".into()
}

/// Base64 from `attachment_data` (standard, padded) into bytes, refusing over [MAX_BYTES].
pub fn decode_standard(b64: &str) -> Result<Vec<u8>, String> {
    let b64 = b64.trim();
    // 4/3 of the cap, plus padding. Reject before allocating a huge decode.
    if b64.len() > (MAX_BYTES / 3 + 1) * 4 + 8 {
        return Err(too_big());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(b64.as_bytes()))
        .map_err(|_| "The attachment data was not valid.".to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err(too_big());
    }
    Ok(bytes)
}

/// One safe path component. Separators become `_`. `.` and `..` become `attachment`.
/// A very long name is cut to [MAX_NAME] bytes, keeping a short extension.
pub fn sanitize_filename(name: &str) -> String {
    let flat: String = name
        .chars()
        .map(|c| if c == '/' || c == '\\' || c == ':' || c == '\0' || c.is_control() { '_' } else { c })
        .collect();
    let flat = flat.trim();
    let flat = if flat.is_empty() || flat.trim_start_matches('.').is_empty() { "attachment" } else { flat };
    truncate_name(flat, MAX_NAME)
}

/// Account folder under the default save dir. Not a hidden name, not a path.
pub fn safe_account(account: &str) -> String {
    let s: String = account
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '+' | '-' | '_') { c } else { '_' })
        .collect();
    let s = s.trim_matches(|c: char| c == '.' || c == '_' || c == '-' || c == '@').to_string();
    let s: String = s.chars().take(80).collect();
    if s.is_empty() || s.starts_with('.') { "account".into() } else { s }
}

fn split_ext(name: &str) -> (String, String) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() && ext.len() <= 40 && !ext.contains(' ') => (stem.to_string(), format!(".{ext}")),
        _ => (name.to_string(), String::new()),
    }
}

fn truncate_name(name: &str, max_bytes: usize) -> String {
    if name.len() <= max_bytes {
        return name.to_string();
    }
    let (mut stem, ext) = split_ext(name);
    let ext = if ext.len() > 40 { String::new() } else { ext };
    let room = max_bytes.saturating_sub(ext.len()).max(1);
    if stem.len() > room {
        let mut end = room.min(stem.len());
        while end > 0 && !stem.is_char_boundary(end) {
            end -= 1;
        }
        stem.truncate(end);
    }
    if stem.is_empty() || stem.trim_start_matches('.').is_empty() {
        stem = "attachment".into();
    }
    let mut out = format!("{stem}{ext}");
    if out.len() > max_bytes {
        let mut end = max_bytes.min(out.len());
        while end > 0 && !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
    }
    if out.is_empty() || out.trim_start_matches('.').is_empty() { "attachment".into() } else { out }
}

/// `home` and `dest` are absolute. `dest` may be lexical (before canonicalize) or canonical.
pub fn dest_allowed(home: &Path, dest: &Path) -> Result<(), String> {
    if !dest.starts_with(home) {
        return Err("Save folder must be inside your home folder.".into());
    }
    let rel = dest.strip_prefix(home).unwrap_or(dest);
    let names: Vec<String> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if names.first().is_some_and(|s| s.eq_ignore_ascii_case("Library")) {
        return Err("Save folder cannot be inside Library.".into());
    }
    if names.iter().any(|s| s.starts_with('.')) {
        return Err("Save folder cannot be inside a hidden folder.".into());
    }
    Ok(())
}

fn expand_user(home: &Path, raw: &str) -> PathBuf {
    let t = raw.trim();
    if t == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = t.strip_prefix("~/") {
        return home.join(rest);
    }
    let p = PathBuf::from(t);
    if p.is_absolute() { p } else { home.join(p) }
}

fn lexical_normal(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn canonical_ancestor(path: &Path) -> std::io::Result<PathBuf> {
    let mut p = path.to_path_buf();
    if p.as_os_str().is_empty() {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "empty path"));
    }
    loop {
        if p.exists() {
            return p.canonicalize();
        }
        if !p.pop() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no ancestor"));
        }
    }
}

/// Create `dest` (or `~/Downloads/Mailview/<account>/`) and return its canonical path.
/// Refuses anything that is not inside `home` after canonicalize, including a symlink out.
fn under_home(home: &Path, home_canon: &Path, path: &Path) -> Result<(), String> {
    let in_given = path.starts_with(home);
    let in_canon = path.starts_with(home_canon);
    if !in_given && !in_canon {
        return Err("Save folder must be inside your home folder.".into());
    }
    if in_given {
        dest_allowed(home, path)?;
    }
    if in_canon {
        dest_allowed(home_canon, path)?;
    }
    Ok(())
}

pub fn resolve_save_dir(home: &Path, dest: Option<&str>, account: &str) -> Result<PathBuf, String> {
    if !home.exists() {
        return Err("Home folder is missing.".into());
    }
    // macOS often has HOME and /var as symlinks (/var -> /private/var). Check both forms
    // before create; the check after canonicalize is what stops a symlink leaving home.
    let home_canon = home.canonicalize().map_err(|e| e.to_string())?;
    let raw = match dest.map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => expand_user(home, d),
        None => home.join("Downloads").join("Mailview").join(safe_account(account)),
    };
    let lexical = lexical_normal(&raw);
    under_home(home, &home_canon, &lexical)?;
    let finish = |canon: PathBuf| -> Result<PathBuf, String> {
        if !canon.is_dir() {
            return Err("Save folder is not a folder.".into());
        }
        dest_allowed(&home_canon, &canon)?;
        Ok(canon)
    };
    if lexical.exists() {
        return finish(lexical.canonicalize().map_err(|e| e.to_string())?);
    }
    let ancestor = canonical_ancestor(&lexical).map_err(|e| format!("Cannot use that folder: {e}"))?;
    dest_allowed(&home_canon, &ancestor)?;
    std::fs::create_dir_all(&lexical).map_err(|e| e.to_string())?;
    finish(lexical.canonicalize().map_err(|e| e.to_string())?)
}

fn numbered(safe: &str, n: u32) -> String {
    if n == 0 {
        return safe.to_string();
    }
    let (stem, ext) = split_ext(safe);
    format!("{stem} ({n}){ext}")
}

/// Only the file signature can choose a system viewer. Never trust the MIME type or suffix.
fn preview_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"%PDF-") {
        Some("pdf")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12)? == b"WEBP" {
        Some("webp")
    } else if bytes.get(4..8)? == b"ftyp" {
        match bytes.get(8..12)? {
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" | b"hevm" | b"hevs" => Some("heic"),
            b"mif1" | b"msf1" | b"heif" => Some("heif"),
            _ => None,
        }
    } else {
        None
    }
}

fn preview_name(filename: &str, bytes: &[u8]) -> Result<String, String> {
    let ext = preview_extension(bytes).ok_or("This file is not a picture or a PDF. Save it and open it yourself.")?;
    let stem: String = filename.chars().take(40).take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    let stem = if stem.is_empty() { "attachment" } else { &stem };
    Ok(format!("{stem}-{:032x}.{ext}", rand::random::<u128>()))
}

#[cfg(target_os = "macos")]
fn quarantine(file: &std::fs::File) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let mut bytes = rand::random::<[u8; 16]>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let id = format!("{:032X}", u128::from_be_bytes(bytes));
    let value = format!("0083;{:x};Mailview;{}-{}-{}-{}-{}", crate::now_ms() / 1000,
        &id[..8], &id[8..12], &id[12..16], &id[16..20], &id[20..]);
    // Mark the open file before the rename, without resolving the pathname a second time.
    // The descriptor and value buffer are live for the duration of the call.
    let rc = unsafe {
        libc::fsetxattr(file.as_raw_fd(), c"com.apple.quarantine".as_ptr(), value.as_ptr().cast(), value.len(), 0, 0)
    };
    if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

fn c_path(p: &Path) -> std::io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(p.as_os_str().as_bytes()).map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "bad path"))
}

/// Rename that fails if `to` already exists, so a race cannot overwrite.
fn rename_noreplace(from: &Path, to: &Path) -> std::io::Result<()> {
    let from_c = c_path(from)?;
    let to_c = c_path(to)?;
    // from/to are NUL-terminated paths in the same directory. The flag refuses an existing target.
    let rc = unsafe { rename_excl(from_c.as_ptr(), to_c.as_ptr()) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
unsafe fn rename_excl(from: *const std::os::raw::c_char, to: *const std::os::raw::c_char) -> i32 {
    extern "C" {
        fn renamex_np(from: *const std::os::raw::c_char, to: *const std::os::raw::c_char, flags: u32) -> i32;
    }
    const RENAME_EXCL: u32 = 0x0000_0004;
    // Pointers come from CString and outlive this call.
    unsafe { renamex_np(from, to, RENAME_EXCL) }
}

#[cfg(target_os = "linux")]
unsafe fn rename_excl(from: *const std::os::raw::c_char, to: *const std::os::raw::c_char) -> i32 {
    extern "C" {
        fn renameat2(olddirfd: i32, oldpath: *const std::os::raw::c_char, newdirfd: i32, newpath: *const std::os::raw::c_char, flags: u32) -> i32;
    }
    const AT_FDCWD: i32 = -100;
    const RENAME_NOREPLACE: u32 = 1;
    // Pointers come from CString and outlive this call.
    unsafe { renameat2(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE) }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
unsafe fn rename_excl(from: *const std::os::raw::c_char, to: *const std::os::raw::c_char) -> i32 {
    extern "C" {
        fn rename(from: *const std::os::raw::c_char, to: *const std::os::raw::c_char) -> i32;
    }
    // Caller checks existence. Pointers come from CString. This build is not a ship target.
    unsafe { rename(from, to) }
}

#[derive(Clone, Copy)]
pub enum Destination<'a> {
    Viewer,
    Downloads(&'a Path),
    Agent(&'a Path),
}

/// Publish a private file only after the write and quarantine step. Never overwrite.
pub fn write_private(dest: Destination<'_>, filename: &str, bytes: &[u8]) -> Result<(PathBuf, u64), String> {
    let tmp_dir;
    let (dir, safe) = match dest {
        Destination::Viewer => {
            tmp_dir = std::env::temp_dir();
            (tmp_dir.as_path(), preview_name(filename, bytes)?)
        }
        Destination::Agent(_) if bytes.len() > MAX_BYTES => return Err(too_big()),
        Destination::Downloads(dir) | Destination::Agent(dir) => (dir, sanitize_filename(filename)),
    };
    if !dir.is_dir() {
        return Err("Save folder is not a folder.".into());
    }
    let mut n = 0u32;
    loop {
        if n > 10_000 {
            return Err("Too many files with that name.".into());
        }
        let path = dir.join(numbered(&safe, n));
        if path.exists() {
            n += 1;
            continue;
        }
        let tmp = dir.join(format!(".mailview-{:032x}.part", rand::random::<u128>()));
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
        let write_tmp = || -> std::io::Result<()> {
            use std::io::Write;
            f.write_all(bytes)?;
            #[cfg(target_os = "macos")]
            if let Err(e) = quarantine(&f) {
                if matches!(dest, Destination::Viewer) {
                    return Err(std::io::Error::other("Mailview could not mark this file as downloaded. Save it and open it yourself."));
                }
                eprintln!("Warning: could not mark a saved attachment as downloaded: {e}");
            }
            f.sync_all()?;
            drop(f);
            Ok(())
        };
        if let Err(e) = write_tmp() {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
        match rename_noreplace(&tmp, &path) {
            Ok(()) => return Ok((path, bytes.len() as u64)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = std::fs::remove_file(&tmp);
                n += 1;
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(e.to_string());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn one_component(s: &str) -> bool {
        let p = Path::new(s);
        let mut c = p.components();
        matches!(c.next(), Some(Component::Normal(_)))
            && c.next().is_none()
            && !s.contains('/')
            && !s.contains('\\')
            && !s.contains('\0')
            && s != "."
            && s != ".."
            && !s.is_empty()
            && s.len() <= MAX_NAME
    }

    #[test]
    fn viewer_recognizes_only_allowed_headers_at_the_start() {
        for (header, ext) in [
            (&b"%PDF-1.7\n"[..], "pdf"),
            (b"\x89PNG\r\n\x1a\n", "png"),
            (b"\xff\xd8\xff\xe0", "jpg"),
            (b"GIF87a", "gif"),
            (b"GIF89a", "gif"),
            (b"RIFF\x1a\x00\x00\x00WEBPVP8 ", "webp"),
            (b"\x00\x00\x00\x18ftypheic", "heic"),
            (b"\x00\x00\x00\x18ftypmif1", "heif"),
        ] {
            assert_eq!(preview_extension(header), Some(ext));
        }
        for bad in [&b"junk%PDF-1.7"[..], b"%PDF", b"GIF", b"RIFF\x00\x00\x00\x00WAVE", b"\0\0\0\x18ftypmp42", b"<plist/>", b""] {
            assert_eq!(preview_name("picture.png", bad).unwrap_err(), "This file is not a picture or a PDF. Save it and open it yourself.");
        }
    }

    #[test]
    fn viewer_names_cannot_select_an_application_or_a_path() {
        let png = b"\x89PNG\r\n\x1a\n";
        for name in ["x.terminal", "a.png.command", "../x.terminal", "/tmp/test.app", "..\\run.sh", "a:b\0c", ".pdf", ""] {
            let safe = preview_name(name, png).unwrap();
            assert!(one_component(&safe));
            assert_eq!(safe.split_once('.').unwrap().1, "png");
            assert_ne!(safe, preview_name(name, png).unwrap());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn quarantine_survives_the_rename_for_both_saves_and_the_viewer() {
        let dir = scratch();
        for dest in [Destination::Agent(&dir), Destination::Downloads(&dir), Destination::Viewer] {
            let (path, _) = write_private(dest, "x.terminal", b"\x89PNG\r\n\x1a\n").unwrap();
            let p = c_path(&path).unwrap();
            let mut buf = [0u8; 128];
            // Both pointers are valid for this call; the buffer length bounds the write.
            let size = unsafe { libc::getxattr(p.as_ptr(), c"com.apple.quarantine".as_ptr(), buf.as_mut_ptr().cast(), buf.len(), 0, 0) };
            std::fs::remove_file(path).unwrap();
            assert!(size > 0);
            let attr = std::str::from_utf8(&buf[..size as usize]).unwrap();
            let fields: Vec<_> = attr.split(';').collect();
            assert_eq!(fields[0], "0083");
            assert!(u64::from_str_radix(fields[1], 16).is_ok());
            assert_eq!(fields[2], "Mailview");
            assert_eq!(fields[3].len(), 36);
        }
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn tricky_names_are_one_safe_component() {
        let long = "a".repeat(300);
        for name in ["../x", "/etc/passwd", "a/b", "..", "", long.as_str(), "foo/../../etc/passwd", "a\\b", ":\0\n", "...", ".pdf"] {
            let safe = sanitize_filename(name);
            assert!(one_component(&safe), "{name:?} -> {safe:?}");
        }
        assert_eq!(sanitize_filename(".."), "attachment");
        assert_eq!(sanitize_filename(""), "attachment");
        assert_eq!(sanitize_filename("..."), "attachment");
        assert!(sanitize_filename("../x").contains('x'));
        assert!(!sanitize_filename("/etc/passwd").starts_with('/'));
        let cut = sanitize_filename(&("b".repeat(290) + ".pdf"));
        assert!(cut.ends_with(".pdf"), "{cut}");
        assert!(cut.len() <= MAX_NAME);
        assert_eq!(sanitize_filename("report.pdf"), "report.pdf");
    }

    #[test]
    fn tricky_names_do_not_escape_the_folder() {
        let dir = std::env::temp_dir().join(format!("mv-name-{}-{}", std::process::id(), rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let canon = dir.canonicalize().unwrap();
        let long = "n".repeat(300);
        for name in ["../x", "/etc/passwd", "a/b", "..", "", long.as_str()] {
            let safe = sanitize_filename(name);
            let joined = canon.join(&safe);
            assert_eq!(joined.parent().unwrap(), canon, "{name:?} -> {safe}");
            assert!(joined.starts_with(&canon));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dest_rules() {
        let home = Path::new("/Users/me");
        assert!(dest_allowed(home, Path::new("/Users/me/Downloads/Mailview/a@b.com")).is_ok());
        assert!(dest_allowed(home, home).is_ok());
        assert!(dest_allowed(home, Path::new("/Users/me/Library")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/Library/Mail")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/library/Mail")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/.ssh")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/.config")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/.config/mailview")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/.gnupg")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me/Downloads/.hidden")).is_err());
        assert!(dest_allowed(home, Path::new("/etc/passwd")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/other/Downloads")).is_err());
        assert!(dest_allowed(home, Path::new("/Users/me2/Downloads")).is_err());
        // A folder named Library that is not ~/Library is fine.
        assert!(dest_allowed(home, Path::new("/Users/me/Downloads/Library")).is_ok());
    }

    #[test]
    fn account_dir_cannot_be_a_path() {
        assert_eq!(safe_account("a@b.com"), "a@b.com");
        assert!(!safe_account("../.ssh").starts_with('.'));
        assert!(!safe_account("../.ssh").contains('/'));
        assert_eq!(safe_account(".."), "account");
        assert_eq!(safe_account(""), "account");
    }

    fn scratch() -> PathBuf {
        let p = std::env::temp_dir().join(format!("mv-save-{}-{}", std::process::id(), rand::random::<u32>()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn resolve_refuses_escape_hidden_and_symlink() {
        let home = scratch();
        let outside = scratch();
        std::fs::create_dir_all(home.join("Downloads")).unwrap();
        std::os::unix::fs::symlink(&outside, home.join("Downloads").join("link")).unwrap();

        let err = resolve_save_dir(&home, Some(&home.join(".ssh").display().to_string()), "a@b.com");
        assert!(err.is_err(), "{err:?}");
        assert!(!home.join(".ssh").exists(), "refused folder must not be created");

        let err = resolve_save_dir(&home, Some(&home.join("Library/Mail").display().to_string()), "a@b.com");
        assert!(err.is_err());
        assert!(!home.join("Library").exists());

        let err = resolve_save_dir(&home, Some(&format!("{}/../../etc", home.display())), "a@b.com");
        assert!(err.is_err(), "{err:?}");

        let err = resolve_save_dir(&home, Some(&home.join("Downloads/link").display().to_string()), "a@b.com");
        assert!(err.is_err(), "symlink out of home: {err:?}");
        assert!(!outside.join("Mailview").exists());

        let ok = resolve_save_dir(&home, None, "a@b.com").unwrap();
        assert_eq!(ok, home.join("Downloads/Mailview/a@b.com").canonicalize().unwrap());
        let sneaky = resolve_save_dir(&home, None, "../.ssh").unwrap();
        assert!(sneaky.starts_with(home.canonicalize().unwrap()));
        assert!(!home.join(".ssh").exists());

        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn write_is_private_and_does_not_overwrite() {
        let dir = scratch();
        let (p1, n) = write_private(Destination::Agent(&dir), "../x", b"one").unwrap();
        assert_eq!(n, 3);
        assert_eq!(p1.canonicalize().unwrap().parent().unwrap(), dir.canonicalize().unwrap());
        assert_eq!(std::fs::read(&p1).unwrap(), b"one");
        let mode = std::fs::metadata(&p1).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "mode {mode:o}");
        assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".part")));

        let (p2, _) = write_private(Destination::Agent(&dir), "../x", b"two").unwrap();
        assert_ne!(p1, p2);
        assert!(p2.file_name().unwrap().to_string_lossy().contains("(1)"));
        assert_eq!(std::fs::read(&p1).unwrap(), b"one");
        assert_eq!(std::fs::read(&p2).unwrap(), b"two");

        let big = vec![0u8; MAX_BYTES + 1];
        assert!(write_private(Destination::Agent(&dir), "big.bin", &big).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decode_caps_size() {
        assert_eq!(decode_standard(&base64::engine::general_purpose::STANDARD.encode(b"hi")).unwrap(), b"hi");
        let big = "A".repeat((MAX_BYTES / 3 + 1) * 4 + 64);
        assert!(decode_standard(&big).is_err());
    }
}
