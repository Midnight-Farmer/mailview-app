import test from 'node:test';
import assert from 'node:assert/strict';
import { isImage, cidKey, cidRefs, cidParts, thumbs, hideCidSrc, chatAtt, b64Bytes, PicCache, THUMB_MAX } from '../ui/images.js';

test('picture types', () => {
  for (const t of ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/heic', 'IMAGE/PNG', 'image/png; name=a.png']) assert.ok(isImage({ mimeType: t }), t);
  for (const t of ['image/svg+xml', 'application/pdf', 'text/html', '', undefined]) assert.ok(!isImage({ mimeType: t }), String(t));
  assert.ok(isImage({ mime: 'image/webp' }));
});

test('cid keys compare', () => {
  assert.equal(cidKey('cid:ii_ABC@x'), 'ii_abc@x');
  assert.equal(cidKey('<ii_ABC@x>'), 'ii_abc@x');
  assert.equal(cidKey('CID:ii_abc%40x'), 'ii_abc@x');
  assert.equal(cidKey('%E0%A4%A'), '%e0%a4%a');
  assert.equal(cidKey(null), '');
  const refs = cidRefs('<img src="cid:a@x"> <td background=\'cid:B@x\'> <div style="background:url(cid:c%40x)">');
  assert.deepEqual([...refs].sort(), ['a@x', 'b@x', 'c@x']);
});

const msg = {
  html: '<p>Hi</p><img src="cid:logo@x">',
  inline: [{ id: 'i1', filename: 'logo.png', mimeType: 'image/png', contentId: 'logo@x' }],
  attachments: [
    { id: 'a1', filename: 'photo.jpg', mimeType: 'image/jpeg', size: 300000, contentId: null },
    { id: 'a2', filename: 'plan.pdf', mimeType: 'application/pdf', size: 1000 },
    { id: 'a3', filename: 'huge.png', mimeType: 'image/png', size: THUMB_MAX + 1 },
    // Same picture as in the text (no inline disposition): not shown twice.
    { id: 'a4', filename: 'logo2.png', mimeType: 'image/png', size: 10, contentId: '<LOGO@x>' },
    { id: 'a5', filename: 'shot.webp', mimeType: 'image/webp' },
    { filename: 'noid.png', mimeType: 'image/png' },
  ],
};

test('thumbnails: images only, not in the text, not huge', () => {
  assert.deepEqual(thumbs(msg).map(t => [t.j, t.x.id]), [[0, 'a1'], [4, 'a5']]);
  assert.deepEqual(thumbs({}), []);
});

test('cid parts come from inline images and files', () => {
  const p = cidParts(msg);
  assert.equal(p.get('logo@x').id, 'i1');
  assert.equal(p.size, 1);
});

test('cid src is held back until the parent fills it in', () => {
  assert.equal(hideCidSrc('<img src="cid:a@x" alt="A">'), '<img data-mv-cid="a@x" alt="A">');
  assert.equal(hideCidSrc("<IMG width=3 SRC = 'cid:b'>"), "<IMG width=3 data-mv-cid = 'b'>");
  assert.equal(hideCidSrc('<img src=cid:c>'), '<img data-mv-cid=c>');
  // Remote and data pictures are left alone.
  assert.equal(hideCidSrc('<img src="https://x/y.png"><img src="data:image/png;base64,AA">'), '<img src="https://x/y.png"><img src="data:image/png;base64,AA">');
  assert.equal(hideCidSrc('<p>src="cid:x"</p>'), '<p>src="cid:x"</p>');
});

test('chat attachments: objects from Google Chat, names from Slack', () => {
  assert.deepEqual(chatAtt('notes.txt'), { name: 'notes.txt', image: false, resource: null, link: null });
  assert.equal(chatAtt(null).name, 'file');
  const a = chatAtt({ name: 'p.png', mime: 'image/png', image: true, resource: 'r1', link: 'https://chat.google.com/x' });
  assert.equal(a.image, true); assert.equal(a.resource, 'r1');
  assert.equal(chatAtt({ name: 'p.png', image: true, resource: null }).image, false);
  assert.equal(chatAtt({ name: 'x', link: 'javascript:alert(1)' }).link, null);
});

test('base64 to bytes', () => {
  assert.deepEqual([...b64Bytes('AAEC/w==')], [0, 1, 2, 255]);
});

test('picture cache drops the oldest and frees it', () => {
  const dropped = [];
  const c = new PicCache({ maxItems: 2, maxBytes: 100, drop: e => dropped.push(e.url) });
  c.set('a', { url: 'u-a', size: 10 });
  c.set('b', { url: 'u-b', size: 10 });
  c.get('a');
  c.set('c', { url: 'u-c', size: 10 });
  assert.deepEqual(dropped, ['u-b']);
  assert.ok(c.get('a') && c.get('c') && !c.get('b'));
  c.set('d', { url: 'u-d', size: 95 });
  assert.deepEqual(dropped, ['u-b', 'u-a', 'u-c']);
  assert.equal(c.bytes, 95);
  // One picture bigger than the cap is still kept (it is on screen).
  c.set('e', { url: 'u-e', size: 500 });
  assert.ok(c.get('e'));
  assert.equal(c.map.size, 1);
});
