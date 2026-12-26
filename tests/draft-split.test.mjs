import test from 'node:test';
import assert from 'node:assert/strict';
import { splitText } from '../ui/draft-split.js';

test('plain quote and forward leave the text', () => {
  const q = splitText('Hi Pat\n\nOn Tue, Pat <p@x.com> wrote:\n> a < b\n>\n> c\n');
  assert.equal(q.text, 'Hi Pat');
  assert.match(q.tail, /^<div class="gmail_quote"[^>]*>On Tue, Pat &lt;p@x.com&gt; wrote:\n&gt; a &lt; b/);
  assert.equal(splitText('On it.\nOn Tue, Pat wrote:\n> a').text, 'On it.');
  assert.equal(splitText('FYI\n\n---------- Forwarded message ---------\nFrom: Pat\n\nText').text, 'FYI');
});

test('text that is not surely a quote stays', () => {
  for (const t of ['', 'Hi', 'On Monday I wrote:\nthe plan', 'On Tue, Pat wrote:\n> a\nMy answer\n> b', 'On Tue, Pat wrote:\n> a\n\nMy answer below', '> only a quoted line'])
    assert.equal(splitText(t), null, t);
});
