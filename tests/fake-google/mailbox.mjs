// One mailbox per account. Store the fields we search, not a Gmail JSON tree per message.
const system = ['INBOX', 'SENT', 'STARRED', 'DRAFT', 'SPAM', 'TRASH', 'UNREAD', 'IMPORTANT',
  'CATEGORY_PERSONAL', 'CATEGORY_SOCIAL', 'CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];
const day = 86_400_000;
const idOf = ({ id, threadId }) => ({ id, threadId });
const header = (headers, name) => headers.find(h => h.name.toLowerCase() === name)?.value || '';
const h = (name, value) => ({ name, value });
const b64 = bytes => bytes.toString('base64url');
const snippet = m => (m.text || m.html?.replace(/<[^>]*>/g, ' ') || '').replace(/\s+/g, ' ').trim().slice(0, 180);

export function fail(code = 404, message = 'Requested entity was not found.') {
  throw Object.assign(new Error(message), { code });
}

export function page(q, key, items, project = x => x) {
  const at = Number(q.get('pageToken') || 0);
  const size = Math.min(500, Number(q.get('maxResults') || 100));
  if (!Number.isSafeInteger(at) || at < 0 || !Number.isInteger(size) || size < 1) fail(400, 'Invalid page');
  const result = { resultSizeEstimate: items.length };
  if (at < items.length) result[key] = items.slice(at, at + size).map(project);
  if (at + size < items.length) result.nextPageToken = String(at + size);
  return result;
}

function quotedPrintable(text) {
  return Buffer.from(text.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
}

function decodeWords(text) {
  return text.replace(/\?=\s+(?==\?[^?]+\?[bq]\?)/gi, '?=').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi,
    (word, charset, encoding, data) => {
      const bytes = encoding.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : quotedPrintable(data.replaceAll('_', ' '));
      try { return new TextDecoder(charset).decode(bytes); } catch { return word; }
    });
}

function entity(raw) {
  let end = raw.indexOf('\r\n\r\n');
  let skip = 4;
  if (end < 0) { end = raw.indexOf('\n\n'); skip = 2; }
  if (end < 0) fail(400, 'Malformed MIME message');
  const headers = [];
  for (const line of raw.toString('utf8', 0, end).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers.push(h(line.slice(0, i), decodeWords(line.slice(i + 1).trim())));
  }
  return { headers, body: raw.subarray(end + skip) };
}

function parameter(value, key) {
  const match = value.match(new RegExp(`;\\s*${key}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i'));
  return match?.[1] || match?.[2] || '';
}

// Walk boundaries on bytes: a multipart upload can contain a 25 MiB file.
function* parts(type, body) {
  const boundary = parameter(type, 'boundary');
  if (!boundary) fail(400, 'Missing MIME boundary');
  const marker = Buffer.from(`--${boundary}`);
  let pos = body.indexOf(marker);
  while (pos >= 0) {
    pos += marker.length;
    if (body[pos] === 45) return;
    const start = body.indexOf(10, pos) + 1;
    pos = body.indexOf(marker, start);
    if (!start || pos < 0) break;
    yield body.subarray(start, pos - (body[pos - 2] === 13 ? 2 : 1));
  }
  fail(400, 'Malformed multipart body');
}

export function upload(type, body) {
  const [meta, raw] = parts(type, body);
  if (!raw) fail(400, 'Missing upload media');
  return { threadId: JSON.parse(entity(meta).body).threadId, raw: entity(raw).body };
}

function parseRaw(raw) {
  if (!raw) fail(400, 'Missing raw message');
  if (!Buffer.isBuffer(raw)) raw = Buffer.from(raw, 'base64url');
  const root = entity(raw);
  const m = { headers: root.headers, files: [], bytes: raw.length, raw };
  function walk({ headers, body }) {
    const type = header(headers, 'content-type') || 'text/plain';
    const mimeType = type.split(';')[0].trim().toLowerCase();
    if (mimeType.startsWith('multipart/')) {
      for (const part of parts(type, body)) walk(entity(part));
      return;
    }
    const encoding = header(headers, 'content-transfer-encoding').toLowerCase();
    if (encoding === 'base64') body = Buffer.from(body.toString('ascii'), 'base64');
    if (encoding === 'quoted-printable') body = quotedPrintable(body.toString('latin1'));
    const disp = header(headers, 'content-disposition');
    const filename = parameter(disp, 'filename') || parameter(type, 'name');
    const contentId = header(headers, 'content-id').replace(/^<|>$/g, '');
    if (filename || contentId || /^attachment/i.test(disp)) {
      m.files.push({ filename, mimeType, data: body, contentId, inline: /^inline/i.test(disp) });
    } else if (mimeType === 'text/plain') m.text = body.toString();
    else if (mimeType === 'text/html') m.html = body.toString();
    else if (mimeType === 'text/calendar') m.calendar = body.toString();
  }
  walk(root);
  m.subject = header(m.headers, 'subject');
  m.from = header(m.headers, 'from');
  m.to = header(m.headers, 'to');
  return m;
}

function attachment(file) {
  const data = file.text != null ? Buffer.from(file.text) : Buffer.from(file.bytes ?? file.data ?? '', 'base64url');
  return { filename: file.filename ?? file.name ?? 'file', mimeType: file.mimeType || 'application/octet-stream',
    data, contentId: file.contentId, inline: file.inline ?? !!file.contentId };
}

function mimeType(m) {
  if (m.files?.some(f => !f.inline)) return 'multipart/mixed';
  if (m.files?.length) return 'multipart/related';
  if (m.calendar != null || (m.html != null && m.text != null)) return 'multipart/alternative';
  return m.html != null ? 'text/html' : 'text/plain';
}

function payload(m, metadata, wanted) {
  const headers = m.headers ? [...m.headers] : [];
  for (const [name, value] of [['From', m.from], ['To', m.to], ['Subject', m.subject], ['Date', new Date(m.date).toUTCString()],
    ['Message-ID', `<${m.id}@example.org>`], ['Content-Type', mimeType(m)]]) {
    if (!header(headers, name.toLowerCase()) && value) headers.push(h(name, value));
  }
  if (metadata) return { mimeType: mimeType(m), headers: wanted.length ? headers.filter(x => wanted.includes(x.name.toLowerCase())) : headers };
  const texts = [];
  for (const [type, content] of [['text/plain', m.text], ['text/html', m.html], ['text/calendar', m.calendar]]) {
    if (content == null) continue;
    const bytes = Buffer.from(content);
    texts.push({ mimeType: type, filename: '', headers: [h('Content-Type', type)], body: { size: bytes.length, data: b64(bytes) } });
  }
  const multi = (type, parts) => ({ mimeType: `multipart/${type}`, filename: '', parts, body: { size: 0 } });
  let part = texts.length === 1 ? texts[0] : multi('alternative', texts);
  const related = [], mixed = [];
  m.files?.forEach(({ filename, mimeType, data, contentId, inline }, i) => {
    const headers = [h('Content-Type', mimeType), h('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`)];
    if (contentId) headers.push(h('Content-ID', `<${contentId}>`));
    (inline ? related : mixed).push({ mimeType, filename, headers, body: { size: data.length, attachmentId: `att${i}` } });
  });
  if (related.length) part = multi('related', [part, ...related]);
  if (mixed.length) part = multi('mixed', [part, ...mixed]);
  part.headers = headers;
  function number(p, id) {
    p.partId = id;
    p.parts?.forEach((child, i) => number(child, id ? `${id}.${i}` : String(i)));
  }
  number(part, '');
  return part;
}

function message(m, q) {
  const format = q.get('format') || 'full';
  const result = { ...idOf(m), labelIds: m.labels, historyId: String(m.historyId) };
  if (format === 'minimal') return result;
  result.internalDate = String(m.date);
  result.snippet = snippet(m);
  if (format === 'raw' && m.raw) result.raw = b64(m.raw);
  else result.payload = payload(m, format === 'metadata', q.getAll('metadataHeaders').map(s => s.toLowerCase()));
  return result;
}

function search(box, q, time) {
  const query = (q.get('q') || '').toLowerCase();
  const tests = q.getAll('labelIds').map(id => m => m.labels.includes(id));
  if (q.get('includeSpamTrash') !== 'true' && !/\b(?:in|label):(trash|spam|anywhere)\b/.test(query) &&
      !q.getAll('labelIds').some(id => id === 'TRASH' || id === 'SPAM')) {
    tests.push(m => !m.labels.includes('TRASH') && !m.labels.includes('SPAM'));
  }
  const now = box.server.now();
  const has = (text, value) => text?.toLowerCase().includes(value);
  function term(token) {
    if (token.startsWith('-')) {
      const positive = term(token.slice(1));
      return m => !positive(m);
    }
    const i = token.indexOf(':');
    const key = i < 0 ? '' : token.slice(0, i);
    const value = token.slice(i + 1).replaceAll('"', '');
    switch (key) {
      case 'in': case 'is': case 'label': {
        if (value === 'anywhere' || value === 'all') return () => true;
        if (value === 'read') return m => !m.labels.includes('UNREAD');
        const id = box.labelId(value === 'drafts' ? 'draft' : value);
        return m => m.labels.includes(id);
      }
      case 'after': case 'before': {
        // Gmail interprets slash dates at midnight PST, timestamps in seconds.
        const date = value.includes('/') ? Date.parse(value.replaceAll('/', '-') + 'T00:00:00-08:00') : Number(value) * 1000;
        return key === 'after' ? m => m.date >= date : m => m.date < date;
      }
      case 'newer_than': case 'older_than': {
        const cutoff = now - Number(value.slice(0, -1)) * ({ d: 1, m: 30, y: 365 })[value.at(-1)] * day;
        return key === 'newer_than' ? m => m.date >= cutoff : m => m.date < cutoff;
      }
      case 'from': case 'to': return m => has(m[key], value === 'me' ? box.email : value);
      case 'subject': return m => has(m.subject, value);
      case 'has': return m => value === 'attachment' && !!m.files?.length;
      case 'filename': return m => m.files?.some(f => has(f.filename, value));
      default: return m => has(m.subject, value) || has(m.from, value) || has(m.to, value) || has(m.text, value) || has(m.html, value);
    }
  }
  for (const token of query.match(/(?:[^\s"]|"[^"]*")+/g) || []) tests.push(term(token));
  return m => m.visible <= time && tests.every(test => test(m));
}

export class Mailbox {
  constructor(server, email) {
    this.server = server;
    this.email = email;
    this.messages = new Map();
    this.threads = new Map();
    this.drafts = new Map();
    this.events = new Map();
    this.labels = system.map(id => ({ id, name: id, type: 'system' }));
    this.history = [];
    this.cursor = 1000;
  }

  labelId(name) {
    const lower = name.toLowerCase();
    return this.labels.find(l => l.name.toLowerCase() === lower || l.id.toLowerCase() === lower)?.id;
  }

  createLabel({ name, labelListVisibility, messageListVisibility }) {
    if (!name) fail(400, 'Missing label name');
    if (this.labelId(name)) fail(409, 'Label name exists or conflicts');
    const label = { id: `Label_${this.labels.length - system.length + 1}`, name, type: 'user', labelListVisibility, messageListVisibility };
    this.labels.push(label);
    return label;
  }

  record(m, change, labelIds) {
    m.historyId = ++this.cursor;
    this.threads.get(m.threadId).historyId = m.historyId;
    this.history.push({ visible: m.visible, id: m.historyId, change, labelIds,
      message: change === 'messagesAdded' ? { ...idOf(m), labelIds: [...m.labels] } : idOf(m) });
    // Bound the change log, not the mailbox. Old checkpoints require a full sync.
    if (this.history.length > 8192) this.history.splice(0, 4096);
  }

  visibleCursor() {
    // Never advance a sync cursor past a change still waiting for the search index.
    const time = this.server.indexTime();
    const pending = this.history.find(r => r.visible > time);
    return pending ? pending.id - 1 : this.cursor;
  }

  changes(q) {
    const start = Number(q.get('startHistoryId'));
    if (!Number.isSafeInteger(start) || start < this.cursor - this.history.length || start > this.cursor) fail();
    const cursor = this.visibleCursor();
    const types = q.getAll('historyTypes').map(type => type.replace(/^(message|label)/, '$1s'));
    let items = this.history.slice(start - this.cursor + this.history.length, cursor - this.cursor + this.history.length);
    if (types.length) items = items.filter(r => types.includes(r.change));
    const result = page(q, 'history', items, ({ id, message, change, labelIds }) => ({
      id: String(id), messages: [message], [change]: [{ message, labelIds }],
    }));
    delete result.resultSizeEstimate;
    return { ...result, historyId: String(cursor) };
  }

  insert(fields, labels, threadId, date, lag = 0) {
    const id = this.server.nextId();
    threadId ||= id;
    let thread = this.threads.get(threadId);
    if (!thread) {
      thread = { id: threadId, messages: [] };
      this.threads.set(threadId, thread);
    }
    const m = Object.assign(fields, { id, threadId, labels, date, visible: lag ? this.server.indexTime() + lag : 0 });
    this.messages.set(id, m);
    thread.messages.push(m);
    if (thread.messages.length > 1 && thread.messages.at(-2).date > date) thread.messages.sort((a, b) => a.date - b.date);
    this.record(m, 'messagesAdded');
    return m;
  }

  addMail({ from, to, subject, text, html, calendar, headers = {}, attachments, labels = ['INBOX', 'UNREAD'], threadId, date }) {
    if (!Array.isArray(headers)) headers = Object.entries(headers).map(([k, v]) => h(k, v));
    const when = date == null ? this.server.now() : Number(new Date(date));
    if (!Number.isFinite(when)) fail(400, 'Invalid date');
    if (Array.isArray(to)) to = to.join(', ');
    const fields = { from: from ?? (header(headers, 'from') || 'post@example.org'),
      to: to ?? (header(headers, 'to') || this.email), subject: subject ?? header(headers, 'subject'),
      text: text ?? (html == null ? '' : undefined), html, calendar, headers, files: attachments?.map(attachment) };
    const ids = labels.map(name => this.labelId(name) || this.createLabel({ name }).id);
    return idOf(this.insert(fields, ids, threadId, when));
  }

  seed(n, seed) {
    if (!Number.isSafeInteger(n) || n < 0) fail(400, 'Invalid thread count');
    let s = 0;
    for (const c of String(seed)) s = Math.imul(s, 31) + c.charCodeAt(0);
    const random = () => (s = (Math.imul(1664525, s) + 1013904223) >>> 0) / 2 ** 32;
    const subjects = ['Studio notes', 'Livraison du colis', '予定の確認', 'Reunión de mañana', 'Rechnung', 'ملاحظات المشروع'];
    const news = [h('List-Unsubscribe', '<mailto:leave@example.org>')];
    const files = [attachment({ filename: 'agenda.txt', mimeType: 'text/plain', text: 'Review the plans' })];
    const tag = this.labelId('Projects') || this.createLabel({ name: 'Projects' }).id;
    const anchor = Math.floor(this.server.now() / 60_000) * 60_000;
    for (let i = 0; i < n; i++) {
      const newsletter = i % 9 === 0;
      const count = i % 211 === 7 ? 40 : newsletter || random() < 0.8 ? 1 : 2 + Math.floor(random() * 5);
      const topic = subjects[Math.floor(random() * subjects.length)];
      const subject = `${i % 71 === 4 ? `${topic} / `.repeat(24) : topic} #${i + 1}`;
      const person = newsletter ? 'Weekly digest <digest@example.org>' : `reader${Math.floor(random() * 300)}@example.com`;
      const text = newsletter ? 'This week: updates and announcements.' : `${topic}: please review before our next meeting.`;
      let threadId;
      for (let j = 0; j < count; j++) {
        const sent = !newsletter && (count === 1 ? random() < 0.12 : j % 2 === 1);
        const labels = sent ? ['SENT'] : random() < 0.77 ? ['INBOX'] : [];
        if (!sent && j === count - 1 && random() < 0.4) labels.push('UNREAD');
        if (random() < 0.08) labels.push('STARRED');
        if (i % 6 === 2) labels.push(tag);
        if (newsletter) labels.push('CATEGORY_PROMOTIONS');
        const m = this.insert({ from: sent ? this.email : person, to: sent ? person : this.email, subject, text,
          files: i % 11 === 1 && !j ? files : undefined, headers: newsletter ? news : undefined,
          html: newsletter ? `<h1>${topic}</h1><p>${text}</p>` : undefined }, labels, threadId,
        anchor - i * 600_000 - (count - j - 1) * 120_000);
        threadId = m.threadId;
      }
    }
    return { threads: n };
  }

  list(kind, q) {
    const time = this.server.indexTime();
    const matches = search(this, q, time);
    const rows = [];
    if (kind === 'threads') {
      for (const t of this.threads.values()) {
        const latest = t.messages.findLast(matches);
        if (latest) rows.push(latest);
      }
    } else {
      for (const m of this.messages.values()) if (matches(m)) rows.push(m);
    }
    rows.sort((a, b) => b.date - a.date || b.historyId - a.historyId);
    if (kind === 'messages') return page(q, kind, rows, idOf);
    return page(q, kind, rows, m => {
      const thread = this.threads.get(m.threadId);
      // A lagging reply must not announce a new version of an existing conversation.
      let historyId = thread.historyId;
      if (thread.messages.some(item => item.visible > time)) {
        historyId = thread.messages.reduce((id, item) => item.visible > time ? id : Math.max(id, item.historyId), 0);
      }
      return { id: m.threadId, snippet: snippet(m), historyId: String(historyId) };
    });
  }

  change(m, action, body) {
    const add = action === 'trash' ? ['TRASH'] : action === 'untrash' ? [] : body.addLabelIds || [];
    const remove = action === 'trash' ? ['INBOX', 'SPAM'] : action === 'untrash' ? ['TRASH'] : body.removeLabelIds || [];
    const removed = remove.filter(id => m.labels.includes(id));
    const added = add.filter(id => !m.labels.includes(id));
    if (removed.length) {
      m.labels = m.labels.filter(id => !removed.includes(id));
      this.record(m, 'labelsRemoved', removed);
    }
    if (added.length) {
      m.labels.push(...added);
      this.record(m, 'labelsAdded', added);
    }
  }

  send({ raw, threadId }) {
    const m = parseRaw(raw);
    const recipients = new Set();
    for (const field of ['to', 'cc', 'bcc']) {
      for (const { name, value } of m.headers) {
        if (name.toLowerCase() !== field) continue;
        for (const addr of value.match(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+/g) || []) recipients.add(addr.toLowerCase());
      }
    }
    const to = [...recipients];
    if (!to.length) fail(400, 'Recipient address required');
    const at = this.server.now();
    m.from ||= this.email;
    delete m.raw;
    m.headers = m.headers.filter(x => !/^message-id$/i.test(x.name));
    const labels = to.includes(this.email) ? ['SENT', 'INBOX'] : ['SENT'];
    const sent = this.insert(m, labels, threadId, at, this.server.state.indexLagMs);
    m.headers.push(h('Message-ID', `<${sent.id}@example.org>`));
    for (const address of to) {
      const other = this.server.accounts.get(address);
      if (!other || other === this) continue;
      const headers = m.headers.filter(x => !/^bcc$/i.test(x.name));
      headers.push(h('Delivered-To', address));
      other.insert({ ...m, headers }, ['INBOX', 'UNREAD'], sent.threadId, at);
    }
    this.server.state.deliveries.push({ at, from: this.email, to, subject: m.subject,
      sendId: header(m.headers, 'x-mailview-send-id'), messageId: sent.id, bytes: m.bytes });
    return { ...idOf(sent), labelIds: labels };
  }

  deleteDraft(id, m) {
    this.drafts.delete(id);
    this.messages.delete(m.id);
    this.record(m, 'messagesDeleted');
    const thread = this.threads.get(m.threadId);
    thread.messages.splice(thread.messages.indexOf(m), 1);
    if (!thread.messages.length) this.threads.delete(m.threadId);
  }

  draft(method, id, q, body) {
    if (method === 'GET' && !id) return page(q, 'drafts', [...this.drafts], ([id, m]) => ({ id, message: idOf(m) }));
    const sending = method === 'POST' && id === 'send';
    if (sending) id = body.id;
    const old = this.drafts.get(id);
    if (id && !old) fail();
    if (sending && old) {
      const result = this.send({ raw: body.message?.raw || old.raw, threadId: body.message?.threadId || old.threadId });
      this.deleteDraft(id, old);
      return result;
    }
    if (method === 'GET' && old) return { id, message: message(old, q) };
    if (method === 'DELETE' && old) return this.deleteDraft(id, old);
    if ((method === 'POST' && !id && !sending) || (method === 'PUT' && old)) {
      const parsed = parseRaw(body.message?.raw);
      if (old) this.deleteDraft(id, old);
      const m = this.insert(parsed, ['DRAFT'], body.message.threadId || old?.threadId, this.server.now());
      id ||= `r${m.id}`;
      this.drafts.set(id, m);
      return { id, message: idOf(m) };
    }
    fail();
  }

  gmail(method, path, q, body) {
    const [kind, id, action, file] = path.split('/');
    if (method === 'GET') {
      if (path === 'profile') return { emailAddress: this.email, historyId: String(this.visibleCursor()),
        messagesTotal: this.messages.size, threadsTotal: this.threads.size };
      if (path === 'labels') return { labels: this.labels };
      if (path === 'settings/sendAs') return { sendAs: [{ sendAsEmail: this.email, displayName: this.email.split('@')[0],
        signature: '', isPrimary: true, isDefault: true, verificationStatus: 'accepted' }] };
      if (path === 'history') return this.changes(q);
      if (path === 'messages' || path === 'threads') return this.list(path, q);
    }
    if (method === 'POST') {
      if (path === 'labels') return this.createLabel(body);
      if (path === 'messages/send') return this.send(body);
      if (path === 'messages/batchModify') {
        for (const id of body.ids) if (this.messages.has(id)) this.change(this.messages.get(id), 'modify', body);
        return;
      }
    }
    if (kind === 'drafts') return this.draft(method, id, q, body);
    const thread = kind === 'threads' && this.threads.get(id);
    const m = kind === 'messages' && this.messages.get(id);
    if (!thread && !m) fail();
    if (method === 'GET' && m && action === 'attachments') {
      const data = /^att\d+$/.test(file) && m.files?.[Number(file.slice(3))]?.data;
      if (!data) fail();
      return { size: data.length, data: b64(data) };
    }
    if (method === 'POST' && ['modify', 'trash', 'untrash'].includes(action)) {
      for (const item of thread ? thread.messages : [m]) this.change(item, action, body);
      // As the real Gmail: IDs and labels, no history ID.
      const brief = item => ({ ...idOf(item), labelIds: item.labels });
      return thread ? { id, messages: thread.messages.map(brief) } : brief(m);
    } else if (method !== 'GET' || action) fail();
    return thread ? { id, historyId: String(thread.historyId), messages: thread.messages.map(m => message(m, q)) } : message(m, q);
  }
}
