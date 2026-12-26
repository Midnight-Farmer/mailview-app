// ⌘+ ⌘− ⌘0 in the desktop app. The View menu has the same keys (zoom.rs). A key that the page takes
// never reaches the menu, so one press is one step. A browser zooms by itself.
let failed = console.error;
export const onZoomError = fn => { failed = fn; };
function zoom(e, step) {
  e.preventDefault();
  e.stopImmediatePropagation();
  window.__TAURI__.core.invoke('zoom', { step }).catch(e => failed(e));
}

/** The page passes the keys of a mail body here too (thread.js). */
export function zoomKey(e) {
  if (window.MAILVIEW_REMOTE || e.metaKey === e.ctrlKey || e.altKey) return;
  if (['+', '='].includes(e.key)) zoom(e, 1);
  else if (['-', '_'].includes(e.key)) zoom(e, -1);
  else if (e.key === '0') zoom(e, 0);
}
window.addEventListener('keydown', zoomKey, true);

// The widths of the columns in shell.css.
const columns = (width, sidebarCollapsed) => (width < 1098 || sidebarCollapsed ? 56 : 224) + Math.min(420, Math.max(340, width * .3));

/**
 * How wide a mail of this width would be at 100 % in this window, in px (0 when the window is not
 * zoomed in). A wide newsletter is made smaller to fit. Without this, ⌘+ makes its place narrower
 * and its text smaller.
 */
export function mailWidthAtNormal(width, sidebarCollapsed) {
  const zoom = window.MAILVIEW_ZOOM / 100, window100 = innerWidth * zoom;
  if (!(zoom > 1)) return 0;
  // One column: there a mail has the whole window, and from there it grows with every step.
  if (innerWidth <= 760) return 728;
  return Math.min(760, width + window100 - innerWidth - columns(window100, sidebarCollapsed) + columns(innerWidth, sidebarCollapsed));
}
