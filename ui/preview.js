// Attachment preview, PDF rendering and file actions.
import { $, P, S, esc, invoke, store, toast } from './state.js';
import { plainError } from './actions.js';
import { mailPic } from './thread.js';
import { b64Bytes } from './images.js';
import { returnFocus } from './widgets.js';

// ---------- attachments: preview pane ----------
export const previewable = x => /^image\/(png|jpe?g|gif|webp|svg\+xml|heic)$/i.test(x.mimeType || '') || /pdf/i.test(x.mimeType || '') || /\.pdf$/i.test(x.filename || '');
const PV = { url: null, att: null, doc: null, token: 0 };
const save = (account, messageId, x) => invoke('save_attachment', { account, messageId, id: x.id, filename: x.filename });
export async function saveAtt(account, messageId, x) {
  try { const p = await save(account, messageId, x); toast(`Saved to ${esc(p)}`); }
  catch (e) { plainError(e, 'save the attachment'); }
}
export async function saveAll(account, m) {
  // Save sequentially: a phone may present a native share sheet for each file.
  let saved = 0;
  try {
    for (const x of m.attachments) {
      const result = await save(account, m.id, x);
      if (result === 'nowhere (cancelled)') break;
      saved++;
    }
    toast(`Saved ${saved} of ${m.attachments.length} files`);
  } catch (e) { plainError(e, `save all files (${saved} of ${m.attachments.length} saved)`); }
}
// PDFs are drawn by PDF.js (ui/vendor/pdfjs): the system web view does not show PDFs inside the app.
let pdfjs = null;
async function pdfLib() {
  if (!pdfjs) {
    pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
  }
  return pdfjs;
}
async function renderPdf(u8, token) {
  const lib = await pdfLib();
  const doc = await lib.getDocument({
    data: u8, isEvalSupported: false, cMapPacked: true,
    cMapUrl: new URL('vendor/pdfjs/cmaps/', location.href).href,
    standardFontDataUrl: new URL('vendor/pdfjs/standard_fonts/', location.href).href,
  }).promise;
  if (PV.token !== token) { doc.destroy(); return; }
  PV.doc = doc;
  const pages = document.createElement('div'); pages.className = 'pv-pages';
  pages.tabIndex = 0;
  pages.setAttribute('role', 'region');
  pages.setAttribute('aria-label', `PDF pages: ${PV.att.x.filename}`);
  $('#pvBody').replaceChildren(pages);
  $('#pvName').textContent = `${PV.att.x.filename} · ${doc.numPages} page${doc.numPages > 1 ? 's' : ''}`;
  const width = pages.clientWidth - 2 * parseFloat(getComputedStyle(pages).paddingLeft), dpr = window.devicePixelRatio || 1;
  for (let n = 1; n <= doc.numPages; n++) {
    if (PV.token !== token) return;
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: Math.min(3, width / page.getViewport({ scale: 1 }).width) });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr);
    c.style.width = `${Math.floor(vp.width)}px`;
    pages.appendChild(c);
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
  }
}
function setDark() {
  $('#pvBody').classList.toggle('inv', P.pvDark);
  $('#pvDark').setAttribute('aria-pressed', !!P.pvDark);
}
function previewError(error) {
  plainError(error, 'preview the attachment');
  $('#pvBody').innerHTML = `<div class="empty-state"><strong>Couldn’t preview this file</strong><button class="btn" id="pvFallback">Open in system viewer</button></div>`;
  $('#pvFallback').onclick = () => $('#pvOpen').click();
}
export async function preview(t, m, x) {
  const token = ++PV.token;
  PV.doc?.destroy(); PV.doc = null;
  if (PV.url) { URL.revokeObjectURL(PV.url); PV.url = null; }
  PV.att = { account: t.account, messageId: m.id, x };
  const body = $('#pvBody'), panel = $('#preview');
  if (panel.hidden) PV.back = document.activeElement;
  $('#pvName').textContent = x.filename || 'Attachment';
  body.replaceChildren(); panel.hidden = false; setDark();
  $('#pvClose').focus({ preventScroll: true });
  const loading = setTimeout(() => {
    if (PV.token === token && !body.firstChild) body.innerHTML = '<div class="pv-wait skel" role="status"><span class="vh">Loading attachment</span></div>';
  }, 150);
  try {
    let blob;
    if (/^image\//i.test(x.mimeType || '') && !/svg/i.test(x.mimeType)) {
      // Reuse the bytes of the thumbnail without tying its cache lifetime to the preview.
      blob = (await mailPic(t.account, m.id, x)).blob;
    } else {
      const data = await invoke('attachment_data', { account: t.account, messageId: m.id, id: x.id });
      if (PV.token !== token) return;
      const bytes = b64Bytes(data);
      if (/pdf/i.test(x.mimeType || '') || /\.pdf$/i.test(x.filename)) return await renderPdf(bytes, token);
      blob = new Blob([bytes], { type: x.mimeType });
    }
    if (PV.token !== token) return;
    const img = new Image(), wrap = document.createElement('div');
    wrap.className = 'pv-img'; img.alt = x.filename || 'Attachment';
    img.onerror = () => { if (PV.token === token) previewError('This device can’t display the image.'); };
    img.src = PV.url = URL.createObjectURL(blob);
    wrap.append(img); body.replaceChildren(wrap);
  } catch (e) {
    if (PV.token === token) previewError(e?.message || e);
  } finally { clearTimeout(loading); }
}
export function closePreview() {
  PV.token++; PV.doc?.destroy(); PV.doc = null; PV.att = null;
  $('#preview').hidden = true; $('#pvBody').replaceChildren();
  if (PV.url) { URL.revokeObjectURL(PV.url); PV.url = null; }
  returnFocus(PV.back);
  PV.back = null;
}
export function firstAttachment() {
  const t = S.shown; if (!t) return;
  for (let i = t.messages.length - 1; i >= 0; i--) { const x = t.messages[i].attachments.find(previewable); if (x) return preview(t, t.messages[i], x); }
  toast('No PDF or image in this conversation.');
}

export function initPreview() {
  $('#pvClose').addEventListener('click', closePreview);
  $('#pvDark').addEventListener('click', () => { P.pvDark = !P.pvDark; store.set('prefs', P); setDark(); });
  $('#preview').addEventListener('keydown', e => {
    const pages = $('#pvBody .pv-pages');
    if (e.key !== 'Tab') {
      const direction = { ArrowDown: 48, ArrowRight: 48, ArrowUp: -48, ArrowLeft: -48 }[e.key];
      if (!direction && !['Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      if (!pages) return;
      if (e.key === 'Home') pages.scrollTop = 0;
      else if (e.key === 'End') pages.scrollTop = pages.scrollHeight;
      else pages.scrollTop += direction || (e.key === 'PageUp' ? -1 : 1) * pages.clientHeight * .9;
      return;
    }
    const first = $('#pvDark'), last = pages || $('#pvFallback') || $('#pvClose');
    if (e.shiftKey ? e.target === first : e.target === last) {
      e.preventDefault(); (e.shiftKey ? last : first).focus();
    }
  });
  $('#pvSave').addEventListener('click', () => PV.att && saveAtt(PV.att.account, PV.att.messageId, PV.att.x));
  $('#pvOpen').addEventListener('click', async () => {
    if (!PV.att) return;
    const { account, messageId, x } = PV.att;
    try { await invoke('open_attachment', { account, messageId, id: x.id, filename: x.filename }); }
    catch (e) {
      const message = e?.message || String(e);
      if (!message.startsWith('This file is not a picture or a PDF.')) return plainError(e, 'open the attachment');
      toast(esc(message), 0, { action: { label: 'Save', run: () => saveAtt(account, messageId, x) } });
    }
  });
}
