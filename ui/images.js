// Pictures in mail and chats. Pure helpers with no DOM, so tests can run them under Node.

/** Pictures bigger than this are not fetched by themselves; the file button stays. */
export const THUMB_MAX = 10 * 1024 * 1024;
/** At most this many cid: pictures are filled in per message. */
export const CID_MAX = 40;

const IMG = /^image\/(png|jpe?g|gif|webp|heic)$/i;
/** A picture the viewer can show inline (not SVG: it can carry script and links). */
export const isImage = x => IMG.test(String(x?.mimeType || x?.mime || '').split(';')[0].trim());

/** "cid:<Abc@X>" or "Abc%40X" -> "abc@x", so the HTML and the Content-ID compare. */
export function cidKey(s) {
  let v = String(s || '').trim().replace(/^cid:/i, '');
  try { v = decodeURIComponent(v); } catch {}
  return v.replace(/^<|>$/g, '').trim().toLowerCase();
}

/** The Content-IDs the HTML shows with cid: (src, background, url()). */
export function cidRefs(html) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/cid:([^"'\s)>]+)/gi)) out.add(cidKey(m[1]));
  out.delete('');
  return out;
}

/** Content-ID -> part, from the inline images and the files of one message. */
export function cidParts(msg) {
  const map = new Map();
  for (const a of [...(msg?.inline || []), ...(msg?.attachments || [])]) {
    const k = cidKey(a.contentId);
    if (k && !map.has(k)) map.set(k, a);
  }
  return map;
}

/** Files of one message to show as pictures under the text: images that are not
 *  already in the text (cid:), with their index in m.attachments. Over THUMB_MAX stay buttons. */
export function thumbs(msg) {
  const refs = cidRefs(msg?.html);
  return (msg?.attachments || []).map((x, j) => ({ x, j }))
    .filter(({ x }) => isImage(x) && x.id && !refs.has(cidKey(x.contentId)) && !(Number(x.size) > THUMB_MAX));
}

/** <img src="cid:..."> -> <img data-mv-cid="..."> so the frame does not draw a broken
 *  picture first. The parent fills in a blob: URL after the frame loads. */
export const hideCidSrc = html => String(html || '').replace(/(<img\b[^>]*?\s)src(\s*=\s*["']?\s*)cid:/gi, '$1data-mv-cid$2');

/** A chat attachment as the UI needs it. Slack still sends only a name. */
export function chatAtt(a) {
  if (typeof a === 'string' || a == null) return { name: a || 'file', image: false, resource: null, link: null };
  return { name: a.name || 'file', mime: a.mime || '', image: !!a.image && !!a.resource, resource: a.resource || null, link: /^https:\/\//i.test(a.link || '') ? a.link : null };
}

/** Standard base64 -> bytes. */
export function b64Bytes(b64) {
  const s = atob(b64), u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

/** Small cache of fetched pictures (key -> { blob, url }), newest use last. Drops the
 *  oldest past maxItems or maxBytes and calls drop(entry) so the blob: URL is freed. */
export class PicCache {
  constructor({ maxItems = 60, maxBytes = 80 * 1024 * 1024, drop = () => {} } = {}) {
    Object.assign(this, { maxItems, maxBytes, drop, map: new Map(), bytes: 0 });
  }
  get(k) {
    const v = this.map.get(k); if (!v) return undefined;
    this.map.delete(k); this.map.set(k, v);
    return v;
  }
  set(k, v) {
    if (this.map.has(k)) this.delete(k);
    this.map.set(k, v); this.bytes += v.size || 0;
    for (const [old, e] of this.map) {
      if (this.map.size <= 1 || (this.map.size <= this.maxItems && this.bytes <= this.maxBytes)) break;
      this.delete(old, e);
    }
    return v;
  }
  delete(k, e = this.map.get(k)) {
    if (!e) return;
    this.map.delete(k); this.bytes -= e.size || 0; this.drop(e);
  }
}
