// A draft made outside Mailview holds the writer's text and the quoted mail in one body. The composer edits only the
// text; the quote ("tail") stays as it is and goes below the signature. Nothing is cut when that is not certain.
const QUOTE = '.gmail_quote, blockquote[type="cite"], .yahoo_quoted, #divRplyFwdMsg, #appendonsend';
const SIGN = '.gmail_signature, .gmail_signature_prefix';
const FWD_LINE = /^-{5,}\s*(Forwarded message|Original Message)\s*-{5,}$/i;
const INTRO = /^On\b.{6,300}\bwrote:$/;
const clean = s => (s || '').replace(/[\s\u00a0\u200b]+/g, ' ').trim();
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Plain text: { text, tail } or null. After an "On … wrote:" line only "> " lines may follow.
export function splitText(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    let next = 0;
    if (FWD_LINE.test(lines[i].trim())) next = lines.length;
    // Mail apps wrap a long intro over two lines.
    else if (INTRO.test(lines[i].trim())) next = i + 1;
    else if (/^On\b/.test(lines[i].trim()) && !INTRO.test((lines[i + 1] || '').trim()) && INTRO.test(clean(`${lines[i]} ${lines[i + 1] || ''}`))) next = i + 2;
    if (!next) continue;
    const rest = lines.slice(next);
    if (next < lines.length && (!rest.some(l => l.startsWith('>')) || rest.some(l => l.trim() && !l.startsWith('>')))) continue;
    if (next >= lines.length && !FWD_LINE.test(lines[i].trim())) continue;
    return { text: lines.slice(0, i).join('\n').trimEnd(), tail: `<div class="gmail_quote" style="white-space:pre-wrap">${esc(lines.slice(i).join('\n').trimEnd())}</div>` };
  }
  return null;
}

const FWD_HEAD = /^(-{5,}\s*(Forwarded message|Original Message)|Begin forwarded message:)/i;
const isIntro = t => INTRO.test(t) || /^Begin forwarded message:$/i.test(t);
const block = n => /^(DIV|P|TABLE|UL|OL|BLOCKQUOTE|H[1-6]|PRE|HR)$/.test(n.nodeName);

// The first node of the last line in n, if that line is a quote intro.
function introLine(n) {
  while (n.nodeType === 1) {
    const kids = [...n.childNodes];
    while (kids.length && !clean(kids.at(-1).textContent)) kids.pop();
    if (!kids.length) return null;
    if (block(kids.at(-1))) { n = kids.at(-1); continue; }
    let from = kids.length - 1;
    while (from > 0 && kids[from - 1].nodeName !== 'BR' && !block(kids[from - 1])) from--;
    // A line inside one inline part (span) can hold more lines.
    if (from === kids.length - 1 && kids[from].nodeType === 1 && kids[from].querySelector('br, div, p')) { n = kids[from]; continue; }
    if (!isIntro(clean(kids.slice(from).map(k => k.textContent).join('')))) return null;
    return from === 0 ? n : kids[from];
  }
  return isIntro(clean(n.textContent)) ? n : null;
}
// The editor has no pre-wrap and no tables: keep the line breaks and rows of the writer's part.
function breakLines(doc, body) {
  for (const el of body.querySelectorAll('[style*="pre-wrap"], [style*="pre-line"]')) {
    const w = doc.createTreeWalker(el, 4), texts = [];
    while (w.nextNode()) if (!w.currentNode.parentNode.closest(QUOTE)) texts.push(w.currentNode);
    for (const t of texts) t.replaceWith(...t.data.split('\n').flatMap((x, i) => i ? [doc.createElement('br'), x] : [x]));
  }
}
function flatten(doc, body) {
  for (const tr of [...body.querySelectorAll('tr')].reverse()) {
    const row = doc.createElement('div');
    [...tr.children].forEach((c, i) => row.append(...(i ? [' '] : []), ...c.childNodes));
    tr.replaceWith(row);
  }
  body.querySelectorAll('table, tbody, thead, tfoot').forEach(n => n.replaceWith(...n.childNodes));
}

// HTML: { html, sign, tail }. null: no quote. false: a quote, but the writer may have typed below or inside it.
// sign: the signature in the draft, if any. parse: html => Document.
export function splitHtml(html, parse) {
  if (!html) return null;
  const doc = parse(html), body = doc.body;
  const css = [...doc.querySelectorAll('style')].map(n => n.outerHTML).join('');
  doc.querySelectorAll('script, style, title, meta, link').forEach(n => n.remove());
  let q = body.querySelector(QUOTE);
  if (!q) return null;
  breakLines(doc, body);
  // Outlook: the marker is a line, and the quoted mail is everything after it.
  const outlook = q.id === 'divRplyFwdMsg' || q.id === 'appendonsend';
  // The line above the quote ("On … wrote:", "Begin forwarded message:") belongs to it.
  const before = n => { let p = n; while (p !== body && !p.previousSibling) p = p.parentNode; return p === body ? null : p.previousSibling; };
  let p = before(q);
  while (p && !clean(p.textContent)) p = before(p);
  q = (p && introLine(p)) || q;
  const range = doc.createRange();
  range.setStartBefore(q); range.setEnd(body, body.childNodes.length);
  const tail = doc.createElement('div'); tail.append(range.cloneContents());
  let signs = [];
  if (!outlook) {
    // Gmail can put the signature below the quote: it is the writer's.
    signs = [...tail.querySelectorAll(SIGN)].filter(n => !n.closest(QUOTE) && !n.parentNode.closest(SIGN));
    signs.forEach(n => n.remove());
    const own = tail.cloneNode(true);
    // A forwarded mail is the whole block. In a reply, only the quoted lines and the intro are not the writer's.
    own.querySelectorAll('.gmail_quote').forEach(n => { if (FWD_HEAD.test(clean(n.textContent))) n.remove(); });
    own.querySelectorAll('blockquote, .gmail_attr').forEach(n => n.remove());
    const left = clean(own.textContent);
    if (left && !isIntro(left)) return false;
  }
  range.deleteContents();
  const above = [...body.querySelectorAll(SIGN)].filter(n => !n.parentNode.closest(SIGN));
  above.forEach(n => n.remove());
  flatten(doc, body);
  // Empty lines above the quote: the composer adds its own.
  for (let last = body.lastChild; last && !clean(last.textContent); last = body.lastChild) last.remove();
  return { html: body.innerHTML, sign: [...above, ...signs].map(n => n.outerHTML).join(''), tail: css + tail.innerHTML };
}
