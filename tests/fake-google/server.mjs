// node tests/fake-google/server.mjs --accounts robin@example.org,finch@example.org --port 0
import { once } from 'node:events';
import { createServer, STATUS_CODES } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Mailbox, fail, page, upload } from './mailbox.mjs';

const gmail = '/gmail/v1/users/me/';
const calendar = '/calendar/v3/';
const scope = ['gmail.modify', 'calendar.events'].map(s => `https://www.googleapis.com/auth/${s}`).join(' ');
const host = '127.0.0.1';

function error(code, message = STATUS_CODES[code]) {
  const [status, reason] = ({ 400: ['INVALID_ARGUMENT', 'badRequest'], 401: ['UNAUTHENTICATED', 'authError'],
    403: ['PERMISSION_DENIED', 'forbidden'], 404: ['NOT_FOUND', 'notFound'], 409: ['ALREADY_EXISTS', 'duplicate'],
    429: ['RESOURCE_EXHAUSTED', 'rateLimitExceeded'], 500: ['INTERNAL', 'backendError'], 503: ['UNAVAILABLE', 'backendError']
  })[code] || ['UNKNOWN', 'unknown'];
  return { error: { code, message, status, errors: [{ domain: 'global', reason, message }] } };
}

function events(box, method, path, q, body) {
  const email = box.email;
  if (method === 'GET' && path === 'users/me/calendarList') {
    return { items: [{ id: email, summary: email, primary: true, accessRole: 'owner', timeZone: 'UTC' }] };
  }
  const [kind, account, resource, id] = path.split('/').map(decodeURIComponent);
  if (kind !== 'calendars' || !['primary', email].includes(account) || resource !== 'events') fail();
  const event = box.events.get(id);
  if (id && !event) fail();
  const time = field => Date.parse(field?.dateTime || field?.date);
  if (method === 'GET') {
    if (id) return event;
    const uid = q.get('iCalUID');
    const start = q.has('timeMin') ? Date.parse(q.get('timeMin')) : -Infinity;
    const end = q.has('timeMax') ? Date.parse(q.get('timeMax')) : Infinity;
    const matches = [...box.events.values()].filter(e => (!uid || uid === e.iCalUID) && time(e.end) > start && time(e.start) < end);
    matches.sort((a, b) => time(a.start) - time(b.start));
    const { items = [], nextPageToken } = page(q, 'items', matches);
    return { items, nextPageToken, timeZone: 'UTC' };
  }
  if (method === 'DELETE' && id) {
    box.events.delete(id);
    return;
  }
  if ((method === 'POST' && !id) || (method === 'PATCH' && id)) {
    const eventId = id || body.id || box.server.nextId();
    if (!id && box.events.has(eventId)) fail(409, 'Event already exists');
    const updated = { status: 'confirmed', organizer: { email, self: true }, iCalUID: `${eventId}@example.org`,
      ...event, ...body, id: eventId, updated: new Date(box.server.now()).toISOString() };
    if (!(time(updated.start) < time(updated.end))) fail(400, 'Invalid event time');
    if (body.conferenceData?.createRequest) updated.hangoutLink = `https://meet.example.org/${eventId}`;
    box.events.set(eventId, updated);
    return updated;
  }
  fail();
}

function google(service, req, path, q, bytes) {
  const { method, headers } = req;
  const type = headers['content-type'] || '';
  if (method === 'POST' && path === '/token') {
    const form = new URLSearchParams(bytes.toString());
    const email = /^fake-refresh-(.+@.+)$/.exec(form.get('refresh_token'))?.[1];
    if (!email || form.get('grant_type') !== 'refresh_token') {
      return [400, { error: 'invalid_grant', error_description: 'Invalid refresh token.' }];
    }
    service.mailbox(email);
    return [200, { access_token: `fake-access-${email}`, token_type: 'Bearer', expires_in: 3600, scope }];
  }
  const email = /^Bearer fake-access-(.+@.+)$/i.exec(headers.authorization)?.[1];
  if (!email) fail(401, 'Invalid credentials');
  const box = service.mailbox(email);
  if (path.startsWith('/chat/v1/') || path.startsWith('/people/v1/')) {
    const api = `${path.split('/')[1]}.googleapis.com`;
    const reply = error(403, `${api} has not been used in project or it is disabled.`);
    reply.error.details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED',
      domain: 'googleapis.com', metadata: { service: api } }];
    return [403, reply];
  }
  if (method === 'POST' && path === `/upload${gmail}messages/send` && q.get('uploadType') === 'multipart') {
    return [200, box.send(upload(type, bytes))];
  }
  const body = bytes.length ? JSON.parse(bytes) : {};
  let result;
  if (path.startsWith(gmail)) result = box.gmail(method, path.slice(gmail.length), q, body);
  else if (path.startsWith(calendar)) result = events(box, method, path.slice(calendar.length), q, body);
  else fail();
  return [result === undefined ? 204 : 200, result];
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

function faultFor(rules, method, path, format) {
  for (const rule of rules) {
    if (rule.times <= 0 || (rule.method && rule.method !== method) || (rule.format && rule.format !== format) || !new RegExp(rule.path).test(path)) continue;
    rule.times = (rule.times ?? 1) - 1;
    return rule;
  }
  return {};
}

function status(rule) {
  const code = rule.code || 500;
  return [code, rule.body ?? error(code)];
}

function respond(res, log, code, body, half = false, html = false) {
  if (res.destroyed) return;
  const data = Buffer.isBuffer(body) ? body : Buffer.from(html ? body : JSON.stringify(body) ?? '');
  if (log) log.status = code;
  res.setHeader('Content-Type', html ? 'text/html' : 'application/json');
  res.setHeader('Content-Length', data.length);
  if (half) res.setHeader('Connection', 'close');
  res.writeHead(code);
  res.end(half ? data.subarray(0, Math.floor(data.length / 2)) : data);
}

// GET /_test/<setting or log>, POST /_test/<operation> with its JSON argument.
// POST /_test/ also accepts several settings in one object.
function control(api, method, name, bytes, res) {
  const settings = ['faults', 'clockOffsetMs', 'indexLagMs', 'down'];
  if (method === 'GET') {
    if (!name) return api.state;
    if ([...settings, 'deliveries', 'requests'].includes(name)) return api[name]();
    fail();
  }
  if (method !== 'POST') fail();
  const value = bytes.length ? JSON.parse(bytes) : {};
  if (name === 'reset') return api.reset();
  if (name === 'addMail') return api.addMail(value);
  if (name === 'seedMailbox') return api.seedMailbox(value.account, value.n, value);
  const changes = name ? { [name]: value?.[name] ?? value } : value;
  for (const [key, arg] of Object.entries(changes)) {
    if (!settings.includes(key)) fail(400, 'Unknown control');
    if (key === 'down' && arg) res.once('finish', () => api.down(true));
    else api[key](arg);
  }
  return { ok: true };
}

export async function start({ port = 0, accounts = [], seed = 1 } = {}) {
  const state = {};
  const boxes = new Map();
  let sequence, generation, url, elapsed;
  const service = {
    state, accounts: boxes,
    now: () => Date.now() + state.clockOffsetMs,
    indexTime: () => performance.now() + elapsed,
    nextId: () => (++sequence).toString(16),
    mailbox(email) {
      if (typeof email !== 'string' || !email.includes('@')) fail(400, 'Missing account');
      email = email.toLowerCase();
      if (!boxes.has(email)) boxes.set(email, new Mailbox(service, email));
      return boxes.get(email);
    },
  };

  const server = createServer(async (req, res) => {
    const signal = generation.signal;
    let log;
    try {
      const { pathname: path, searchParams: q } = new URL(req.url, url);
      if (path.startsWith('/_test/')) {
        if (`http://${req.headers.host}` !== url || (req.headers.origin && req.headers.origin !== url)) fail(403, 'Local tests only');
        const result = control(api, req.method, path.slice(7), await readBody(req), res);
        return respond(res, null, 200, result);
      }
      log = { method: req.method, path, status: 0, at: service.now() };
      const email = /^Bearer fake-access-(.+@.+)$/i.exec(req.headers.authorization)?.[1];
      if (boxes.has(email)) log.account = email;
      const format = q.get('format');
      if (format) log.format = format;
      state.requests.push(log);
      const rule = faultFor(state.faults, req.method, path, format);
      const { action, ms = 100 } = rule;
      if (state.down || action === 'drop-before') return res.destroy();
      const bytes = await readBody(req);
      if (signal.aborted) return res.destroy();
      if (action === 'status') return respond(res, log, ...status(rule));
      if (action === 'html-502') return respond(res, log, 502, '<html><h1>Bad Gateway</h1></html>', false, true);
      if (action === 'delay-before' || action === 'accept-then-commit-late') {
        await delay(ms, null, { signal });
        if (action === 'delay-before' && res.destroyed) return;
      }
      const result = google(service, req, path, q, bytes);
      if (action === 'drop-after') return res.destroy();
      if (action === 'status-after') return respond(res, log, ...status(rule));
      if (action === 'delay-after') {
        // Freeze this version before another client changes the message's labels.
        result[1] = Buffer.from(JSON.stringify(result[1]) ?? '');
        await delay(ms, null, { signal });
      }
      respond(res, log, ...result, action === 'half-answer');
    } catch (err) {
      if (signal.aborted || res.destroyed) return res.destroy();
      const code = Number.isInteger(err.code) ? err.code : err instanceof SyntaxError ? 400 : 500;
      respond(res, log, code, error(code, code === 400 ? 'Bad request' : err.message));
    }
  });

  function listen() {
    server.listen(port, host);
    return once(server, 'listening');
  }

  function stop() {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    return closed;
  }

  // Refuse the TCP connection, not just the request: reqwest distinguishes
  // connect errors. Restore the listener in-process with await api.down(false).
  let offline = false, transition;
  Object.defineProperty(state, 'down', {
    enumerable: true,
    get: () => offline,
    set(value) {
      if (value === offline) return;
      offline = value;
      transition = offline ? stop() : listen();
    },
  });

  function reset() {
    generation?.abort();
    generation = new AbortController();
    sequence = 0x10000000000;
    elapsed = 0;
    boxes.clear();
    Object.assign(state, { requests: [], deliveries: [], faults: [], clockOffsetMs: 0, indexLagMs: 0, down: false });
    for (const account of accounts) {
      const box = service.mailbox(typeof account === 'string' ? account : account.email);
      if (account.n) box.seed(account.n, seed);
    }
    return { ok: true };
  }

  const api = {
    state, reset,
    advanceIndex(ms) { elapsed += ms; },
    addMail: mail => service.mailbox(mail.account).addMail(mail),
    historyId: email => String(service.mailbox(email).visibleCursor()),
    seedMailbox: (email, n, options = {}) => service.mailbox(email).seed(n, options.seed ?? seed),
    deliveries: () => state.deliveries,
    requests: () => state.requests,
    faults(rules) {
      if (rules !== undefined) {
        if (!Array.isArray(rules)) fail(400, 'Expected a fault list');
        state.faults = rules.map(rule => ({ ...rule, path: rule.path instanceof RegExp ? rule.path.source : rule.path }));
      }
      return state.faults;
    },
    indexLagMs: (ms = state.indexLagMs) => state.indexLagMs = ms,
    clockOffsetMs: (ms = state.clockOffsetMs) => state.clockOffsetMs = ms,
    down(value) {
      if (value === undefined) return state.down;
      state.down = value;
      return transition;
    },
    close() {
      generation.abort();
      return stop();
    },
  };
  reset();
  await listen();
  port = server.address().port;
  url = `http://${host}:${port}`;
  return Object.assign(api, { url });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { port: { type: 'string' }, accounts: { type: 'string' }, seed: { type: 'string' } } });
  const api = await start({ port: Number(values.port || 0), accounts: values.accounts?.split(','), seed: values.seed });
  console.log(api.url);
}
