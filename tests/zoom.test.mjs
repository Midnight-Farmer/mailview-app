import assert from 'node:assert/strict';
import test from 'node:test';

const steps = [];
let heard;
Object.assign(globalThis, { innerWidth: 1440, window: {
  addEventListener: (type, fn) => { heard = [type, fn]; },
  __TAURI__: { core: { invoke: async (cmd, args) => { steps.push([cmd, args.step]); } } },
} });
const { mailWidthAtNormal, zoomKey } = await import('../ui/zoom.js');
const press = (key, more = {}) => {
  const e = { key, metaKey: true, ctrlKey: false, altKey: false, taken: 0, preventDefault() { e.taken++; }, stopImmediatePropagation() { e.taken++; }, ...more };
  steps.length = 0; zoomKey(e);
  return [e.taken, ...steps.map(s => s.join(' '))];
};

test('⌘+ ⌘= ⌘− ⌘0 each make one step and reach nothing else', () => {
  assert.deepEqual(heard, ['keydown', zoomKey]);
  for (const [key, step] of [['+', 1], ['=', 1], ['-', -1], ['_', -1], ['0', 0]]) assert.deepEqual(press(key), [2, `zoom ${step}`], key);
  for (const more of [{ metaKey: false }, { altKey: true }, { ctrlKey: true }]) assert.deepEqual(press('+', more), [0]);
  for (const key of ['1', 'j', ')']) assert.deepEqual(press(key), [0], key);
});

test('a browser keeps its own zoom keys', () => {
  window.MAILVIEW_REMOTE = true;
  assert.deepEqual(press('+'), [0]);
  assert.equal(mailWidthAtNormal(500, false), 0);
  delete window.MAILVIEW_REMOTE;
});

// 640 px is a usual newsletter. thread.js makes it smaller only when the window at 100 % does.
test('a wide mail never gets smaller on the screen when the size goes up', () => {
  for (const [full, collapsed] of [[800, false], [1100, false], [1440, false], [1440, true], [1920, false]]) {
    let before = 0;
    for (const zoom of [100, 115, 125, 150, 175, 200]) {
      window.MAILVIEW_ZOOM = zoom; globalThis.innerWidth = Math.floor(full / (zoom / 100));
      const side = innerWidth < 1100 || collapsed ? 56 : 224, list = Math.min(420, Math.max(340, innerWidth * .3));
      const width = innerWidth <= 760 ? innerWidth - 32 : Math.min(760, innerWidth - side - list - 64);
      const shown = Math.min(640, Math.max(width, mailWidthAtNormal(width, collapsed))) * zoom / 100;
      assert.ok(shown > before, `${full} px at ${zoom} %: ${before} → ${shown}`);
      before = shown;
    }
  }
});
