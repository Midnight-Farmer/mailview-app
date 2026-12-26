// g-then-a-letter. Pure so tests can run it under Node. No DOM.
// Mail, calendar and chats share one rule: while g is waiting, a key that is
// not a go-to target is swallowed. It must not fall through to a single-key shortcut.
// After the chord ends, m / y / c / b stay swallowed until LATE_WINDOW from that g.

export const G_WINDOW = 2500;
export const LATE_WINDOW = 5000;

const GO_MODE = { m: 'mail', c: 'chats', y: 'calendar' };
const GO_VIEW = { i: 'inbox', s: 'starred', t: 'sent', d: 'drafts', e: 'done', a: 'all', h: 'snoozed', l: 'scheduled', w: 'waiting' };
// These single-key actions collide with a slow g chord. Swallow them for LATE_WINDOW.
// w (notifications for the conversation) is also g w (waiting).
const LATE_KEY = { m: 1, y: 1, c: 1, b: 1, w: 1 };
// Hold-to-repeat is for moving. Action letters (mute, block, archive, …) must not repeat.
const HOLD_OK = new Set(['j', 'k', 'J', 'K', 'n', 'N', '[', ']', ' ', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp']);

/** What this key does after g. 'none' means the window is closed (treat the key normally).
 *  mode is mail, chats or calendar; the answer does not change with it. */
export function gAction(prevGAt, now, key, mode, lastG = 0) {
  if (!mode) return 'none';
  const k = String(key).toLowerCase();
  const open = prevGAt && now - prevGAt < G_WINDOW;
  if (!open) return lastG && now - lastG < LATE_WINDOW && LATE_KEY[k] ? 'swallow' : 'none';
  const go = GO_MODE[k];
  if (go) return 'mode:' + go;
  const view = GO_VIEW[k];
  if (view) return 'view:' + view;
  return 'swallow';
}

/** Next g state after a key. A swallowed key or a finished go-to ends the open chord
 *  but keeps gLast, so a later m / y / c / b still does nothing for LATE_WINDOW. */
export function stepG(state, now, key, mode) {
  const gAt = state.gAt || 0, gLast = state.gLast || 0;
  const act = gAction(gAt, now, key, mode, gLast);
  if (act === 'none') {
    return {
      act,
      gAt: gAt && now - gAt < G_WINDOW ? gAt : 0,
      gLast: gLast && now - gLast < LATE_WINDOW ? gLast : 0,
    };
  }
  return { act, gAt: 0, gLast };
}

export function ignoreKeyRepeat(key) {
  return !HOLD_OK.has(key);
}
