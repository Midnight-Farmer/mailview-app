// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gAction, stepG, ignoreKeyRepeat, G_WINDOW, LATE_WINDOW } from '../ui/keys.js';

const t0 = 1_000_000;
const modes = ['mail', 'calendar', 'chats'];

test('g then y inside the window is calendar, in every mode', () => {
  for (const mode of modes) {
    assert.equal(gAction(t0, t0 + 100, 'y', mode), 'mode:calendar');
    assert.equal(gAction(t0, t0 + G_WINDOW - 1, 'y', mode), 'mode:calendar');
  }
});

test('g then m is mail and g then c is chats', () => {
  assert.equal(gAction(t0, t0 + 200, 'm', 'calendar'), 'mode:mail');
  assert.equal(gAction(t0, t0 + 200, 'c', 'mail'), 'mode:chats');
});

test('a view letter goes to that view', () => {
  assert.equal(gAction(t0, t0 + 10, 'i', 'chats'), 'view:inbox');
  assert.equal(gAction(t0, t0 + 10, 'I', 'mail'), 'view:inbox');
  assert.equal(gAction(t0, t0 + 10, 'w', 'calendar'), 'view:waiting');
  assert.equal(gAction(t0, t0 + 10, 'l', 'mail'), 'view:scheduled');
});

test('a key after the window is not a g action, so a single-key shortcut may run', () => {
  assert.equal(gAction(t0, t0 + G_WINDOW, 'y', 'mail'), 'none');
  assert.equal(gAction(t0, t0 + 2500, 'm', 'mail'), 'none');
  assert.equal(gAction(t0, t0 + 4000, 'y', 'mail'), 'none');
  assert.equal(gAction(0, t0 + 100, 'y', 'mail'), 'none');
});

test('a key that is not a go-to target is swallowed, and does not fall through', () => {
  for (const mode of modes) {
    assert.equal(gAction(t0, t0 + 400, 'j', mode), 'swallow');
    assert.equal(gAction(t0, t0 + 400, 'b', mode), 'swallow');
    assert.equal(gAction(t0, t0 + 400, 'g', mode), 'swallow');
    assert.equal(gAction(t0, t0 + 400, 'Tab', mode), 'swallow');
  }
});

test('mode letters are not case-sensitive', () => {
  assert.equal(gAction(t0, t0 + 100, 'Y', 'mail'), 'mode:calendar');
  assert.equal(gAction(t0, t0 + 100, 'M', 'chats'), 'mode:mail');
  assert.equal(gAction(t0, t0 + 100, 'C', 'mail'), 'mode:chats');
});

test('a late go-to letter within 5 s does nothing', () => {
  assert.equal(gAction(0, 4000, 'm', 'mail', 1000), 'swallow');
  assert.equal(gAction(0, 4000, 'y', 'mail', 1000), 'swallow');
  assert.equal(gAction(0, 4000, 'c', 'calendar', 1000), 'swallow');
  assert.equal(gAction(0, 4000, 'b', 'mail', 1000), 'swallow');
  assert.equal(gAction(0, 4000, 'M', 'mail', 1000), 'swallow');
  assert.equal(gAction(0, 4000, 'B', 'chats', 1000), 'swallow');
  // A slow g w (waiting) must not change the conversation's notifications.
  assert.equal(gAction(0, 4000, 'w', 'mail', 1000), 'swallow');
  assert.equal(gAction(0, 7000, 'w', 'mail', 1000), 'none');
  assert.equal(gAction(0, 1000 + LATE_WINDOW, 'm', 'mail', 1000), 'none');
  assert.equal(gAction(0, 7000, 'm', 'mail', 1000), 'none');
  assert.equal(gAction(0, 4000, 'j', 'mail', 1000), 'none');
});

test('a swallowed key or a finished go-to does not cancel the late window', () => {
  const armed = { gAt: t0, gLast: t0 };
  const afterJ = stepG(armed, t0 + 200, 'j', 'mail');
  assert.equal(afterJ.act, 'swallow');
  assert.equal(afterJ.gAt, 0);
  assert.equal(afterJ.gLast, t0);
  for (const k of ['m', 'y', 'c', 'b']) {
    assert.equal(stepG(afterJ, t0 + 400, k, 'mail').act, 'swallow');
    assert.equal(stepG(afterJ, t0 + 3000, k, 'calendar').act, 'swallow');
  }
  const afterInbox = stepG(armed, t0 + 200, 'i', 'chats');
  assert.equal(afterInbox.act, 'view:inbox');
  assert.equal(afterInbox.gLast, t0);
  assert.equal(stepG(afterInbox, t0 + 2800, 'm', 'mail').act, 'swallow');
  assert.equal(stepG(afterJ, t0 + LATE_WINDOW, 'y', 'mail').act, 'none');
});

test('key repeat is ignored for action letters, not for moving', () => {
  for (const k of ['m', 'b', 'e', 'y', 'c', 's', 'u', 'g', 'w']) assert.equal(ignoreKeyRepeat(k), true);
  for (const k of ['j', 'k', 'n', ' ', 'ArrowDown', 'PageDown']) assert.equal(ignoreKeyRepeat(k), false);
});
