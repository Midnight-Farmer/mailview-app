//! ⌘+ ⌘− ⌘0: the size of everything in the window. The web view scales the page and the mail in it,
//! so a larger size also means fewer columns (the layout sees a narrower window). Kept per Mac.
use crate::{extras, gmail::Res};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};

/// Percent. At 200 the smallest window is still 400 × 240 for the page.
const STEPS: [u16; 8] = [75, 85, 100, 115, 125, 150, 175, 200];
const NORMAL: u16 = 100;

fn next(now: u16, step: i8) -> u16 {
    match step {
        0 => NORMAL,
        1.. => STEPS.iter().copied().find(|s| *s > now).unwrap_or(STEPS[STEPS.len() - 1]),
        _ => STEPS.iter().rev().copied().find(|s| *s < now).unwrap_or(STEPS[0]),
    }
}

/// config.json can be edited by hand. Never open a window that nobody can read.
fn saved(config: &serde_json::Value) -> u16 {
    let percent = config["zoom"].as_u64().unwrap_or(NORMAL as u64);
    percent.clamp(STEPS[0] as u64, STEPS[STEPS.len() - 1] as u64) as u16
}

/// The page cannot see its own size. It needs the number to fit a wide newsletter (ui/zoom.js).
fn tell_page(percent: u16) -> String {
    format!("window.MAILVIEW_ZOOM = {percent}")
}

fn show(window: &WebviewWindow, percent: u16) {
    let _ = window.eval(tell_page(percent));
    if let Err(e) = window.set_zoom(percent as f64 / 100.0) {
        eprintln!("Cannot change the size: {e}");
    }
}

static NOW: Mutex<Option<u16>> = Mutex::new(None);

/// A new window gets the size of the last time. This script runs before the page's own.
pub fn first_script() -> String {
    tell_page(saved(&crate::config()))
}

pub fn restore(window: &WebviewWindow) {
    let percent = saved(&crate::config());
    *NOW.lock().unwrap() = Some(percent);
    if percent != NORMAL { show(window, percent); }
}

/// The next page of the same window (after setup or a reload) starts with the old number.
pub fn page_loaded(window: &WebviewWindow) {
    if let Some(percent) = *NOW.lock().unwrap() { let _ = window.eval(tell_page(percent)); }
}

/// The page takes the keys (ui/zoom.js); the View menu is for the mouse and for a page that is not there yet.
#[tauri::command]
pub fn zoom(app: AppHandle, step: i8) -> Res<()> {
    let Some(window) = app.get_webview_window("main") else { return Ok(()) };
    let mut now = NOW.lock().unwrap();
    let before = now.unwrap_or(NORMAL);
    let percent = next(before, step);
    if percent == before { return Ok(()); }
    show(&window, percent);
    *now = Some(percent);
    extras::update_config(|c| {
        if percent == NORMAL { c.remove("zoom"); } else { c.insert("zoom".into(), percent.into()); }
        Ok(())
    })
}

/// Zoom items at the top of the View menu, with the keys that every Mac app uses.
pub fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, PredefinedMenuItem};
    let Some(menu) = app.menu() else { return Ok(()) };
    let view = menu.items()?.into_iter().find_map(|i| i.as_submenu().filter(|s| s.text().is_ok_and(|t| t == "View")).cloned());
    let Some(view) = view else { return Ok(()) };
    view.insert_items(&[
        &MenuItem::with_id(app, "zoom-0", "Actual Size", true, Some("CmdOrCtrl+0"))?,
        &MenuItem::with_id(app, "zoom-1", "Zoom In", true, None::<&str>)?,
        &MenuItem::with_id(app, "zoom--1", "Zoom Out", true, Some("CmdOrCtrl+-"))?,
        &PredefinedMenuItem::separator(app)?,
    ], 0)?;
    #[cfg(target_os = "macos")]
    plus_key();
    Ok(())
}

/// Tauri's menu keys have no plain "+" (only "=" and the one of the number pad).
#[cfg(target_os = "macos")]
fn plus_key() {
    use objc2_app_kit::{NSApplication, NSEventModifierFlags};
    use objc2_foundation::{ns_string, MainThreadMarker};
    let item = MainThreadMarker::new().and_then(|main| NSApplication::sharedApplication(main).mainMenu())
        .and_then(|menu| menu.itemWithTitle(ns_string!("View"))).and_then(|view| view.submenu())
        .and_then(|view| view.itemWithTitle(ns_string!("Zoom In")));
    let Some(item) = item else { return eprintln!("The Zoom In menu item has no key.") };
    item.setKeyEquivalent(ns_string!("+"));
    item.setKeyEquivalentModifierMask(NSEventModifierFlags::Command);
}

/// True when the menu item was one of ours.
pub fn menu_event(app: &AppHandle, id: &str) -> bool {
    let Some(step) = id.strip_prefix("zoom-").and_then(|s| s.parse().ok()) else { return false };
    if let Err(e) = zoom(app.clone(), step) { eprintln!("{e}"); }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_stop_at_the_ends_and_zero_is_normal() {
        let walk = |mut at: u16, step| {
            let mut seen = vec![at];
            while next(at, step) != at { at = next(at, step); seen.push(at); }
            seen
        };
        assert_eq!(walk(75, 1), STEPS);
        assert_eq!(walk(200, -1), STEPS.iter().rev().copied().collect::<Vec<_>>());
        assert_eq!((next(200, 0), next(75, 0)), (100, 100));
        // A size between two steps goes to the nearest step on that side.
        assert_eq!((next(110, 1), next(110, -1)), (115, 100));
    }

    #[test]
    fn a_wrong_saved_size_is_still_readable() {
        for (config, percent) in [
            (serde_json::json!({}), 100), (serde_json::json!({ "zoom": 150 }), 150), (serde_json::json!({ "zoom": "big" }), 100),
            (serde_json::json!({ "zoom": 1 }), 75), (serde_json::json!({ "zoom": 90000 }), 200), (serde_json::json!({ "zoom": -5 }), 100),
        ] {
            assert_eq!(saved(&config), percent, "{config}");
        }
    }
}
