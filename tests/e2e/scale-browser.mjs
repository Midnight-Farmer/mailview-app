// Optional Linux profiler for scale.test.mjs. All mail goes to the loopback fake.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchChrome } from '../../web/proof/chrome.mjs';
import { until } from './harness.mjs';

async function browser(host) {
  const chrome = await launchChrome({ debugPort: 0 });
  try {
    const port = await until(() => {
      try { return Number(readFileSync(join(chrome.profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }, Boolean, 'Chrome debug port');
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
    const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await once(ws, 'open');
    const pending = new Map();
    let seq = 0, trace, traced;
    ws.onmessage = event => {
      const { id, result, error, method, params } = JSON.parse(event.data);
      if (method === 'Tracing.dataCollected') trace.push(...params.value);
      if (method === 'Tracing.tracingComplete') traced();
      if (!pending.has(id)) return;
      const { resolve, reject } = pending.get(id);
      pending.delete(id);
      if (error) reject(new Error(error.message)); else resolve(result);
    };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => reject(Error(`Timed out in ${method}`)), 300000);
      pending.set(id, { resolve(value) { clearTimeout(timer); resolve(value); },
        reject(error) { clearTimeout(timer); reject(error); } });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    await cdp('Page.enable');
    await cdp('Network.enable');
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      if (window === window.top) {
        window.frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        window.firstRows = (async () => {
          while (!document.querySelector('#list .row')) await frame();
          return performance.now();
        })();
      }
    ` });
    await cdp('Page.navigate', { url: host.url + '/pair' });
    await until(() => evaluate('!!document.querySelector("#code") && document.readyState === "complete"'), Boolean, 'pairing form');
    const code = (await host.cli('pair')).match(/\b\d{6}\b/)[0];
    await evaluate(`document.querySelector('#code').value='${code}'; document.querySelector('#pairForm').requestSubmit()`);
    await until(() => evaluate('!!document.querySelector("#list .row")'), Boolean, 'first rows', 30000);
    console.log('paired in browser', await evaluate('firstRows'));
    // Longest main-thread task in CPU time: a busy box stretches the wall clock.
    const longestTask = async work => {
      trace = [];
      await cdp('Tracing.start', { transferMode: 'ReportEvents', categories: '__metadata,disabled-by-default-devtools.timeline' });
      const result = await work();
      const complete = new Promise(resolve => { traced = resolve; });
      await cdp('Tracing.end');
      await complete;
      const threads = new Set(trace.filter(e => e.name === 'thread_name' && e.args.name === 'CrRendererMain').map(e => `${e.pid}|${e.tid}`));
      const tasks = trace.filter(e => e.name === 'RunTask' && e.tdur && threads.has(`${e.pid}|${e.tid}`)).map(e => e.tdur / 1000);
      assert.ok(tasks.length, 'No main-thread tasks in the trace');
      return { ...result, longestCpu: Math.max(...tasks), over50: tasks.filter(t => t > 50).length };
    };
    return { cdp, evaluate, longestTask, async close() { ws.close(); await chrome.close(); } };
  } catch (e) { await chrome.close(); throw e; }
}

// Run inside the real page. Trigger the same delegated handlers as taps and keys.
async function interact(phone, bulk) {
  const { S } = await import('/state.js');
  const { rowsReady } = await import('/list.js');
  const $ = selector => document.querySelector(selector);
  const press = key => document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }));
  const measures = {};
  const time = async (name, act, ready) => {
    const start = performance.now();
    act();
    do {
      await window.frame();
      if (performance.now() - start > 15000) throw Error(`Timed out: ${name} (${S.view}, ${S.rows.length} rows)`);
    } while (!ready());
    measures[name] = performance.now() - start;
  };
  const view = v => rowsReady() && S.view === v && !!$('#list .row');
  const input = q => {
    $('#search').value = q;
    $('#search').dispatchEvent(new Event('input', { bubbles: true }));
  };
  await time('account', () => press('1'), () => view('inbox') && S.filter !== 'all');
  await time('all', () => press('0'), () => view('inbox') && S.filter === 'all');
  await time('g-s', () => { press('g'); press('s'); }, () => view('starred'));
  await time('g-i', () => { press('g'); press('i'); }, () => view('inbox'));
  for (const q of ['Lakeside', 'Workshop Lakeside', 'from:Editor17', 'Workshop', 'absentword', 'typing']) {
    await time(q, () => {
      if (q === 'typing') for (let i = 1; i <= 8; i++) input('Workshop'.slice(0, i));
      else input(q);
    }, () => rowsReady() && (q === 'absentword' ? !$('#empty').hidden : !!$('#list .row')));
  }
  if (bulk) {
    await time('batch', () => input('Workshop in:inbox'), () => rowsReady());
    if (S.rows.length !== 200) throw Error('Expected 200 search hits');
    await time('select + archive 200', () => {
      $('#list .av').click(); $('#selectAll').click(); $('[data-pick=done]').click();
    }, () => !S.picked.size && !S.rows.some(r => r.labels.includes('INBOX')));
  }
  await time('clear', () => input(''), () => view('inbox'));
  if (bulk) return measures;
  const open = (name, act, index) => time(name, act, () => S.shown?.id === S.rows[index]?.id && !!$('#thread .msg'));
  const click = i => $(`#list [data-i="${i}"] .row-open`).click();
  await open('open', () => click(2), 2);
  await open('next', () => press('j'), 3);
  await open('previous', () => press('k'), 2);
  await time('labels', () => press('l'), () => !$('#labels').hidden && !!$('#lList [data-i]'));
  $('#labels [data-close]').click();
  if (phone) await time('back', () => $('#backBtn').click(), () => !S.reading);
  const big = S.rows.findIndex(r => r.subject.endsWith(' #5'));
  await open('2 MiB', () => click(big), big);
  if (phone) await time('back', () => $('#backBtn').click(), () => !S.reading);
  await open('return', () => click(1), 1);
  const next = S.rows[2].id;
  await time('archive', () => press('e'), () => phone ? !S.reading : S.shown?.id === next);
  return measures;
}

async function scroll(step) {
  const { S } = await import('/state.js');
  const list = document.querySelector('#list');
  const h = list.querySelector('.row').offsetHeight;
  let longest = 0, empty = 0;
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) longest = Math.max(longest, entry.duration);
  });
  observer.observe({ type: 'longtask' });
  for (let i = 0; i <= 5000; i += step) {
    list.scrollTop = (i <= 2500 ? i : 5000 - i) * h;
    await window.frame();
    const rect = list.getBoundingClientRect();
    if (!document.elementFromPoint(rect.left + 80, rect.top + 80)?.closest('.row,.grp')) empty++;
  }
  await window.frame();
  observer.disconnect();
  return { rows: S.rows.length, mounted: list.querySelectorAll('.row').length, empty, longest };
}

async function resize({ cdp }, mobile) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1440, height: mobile ? 844 : 900, deviceScaleFactor: 1, mobile });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: mobile });
}

// Headless Chrome does not show a page again after a lifecycle freeze.
const show = ({ evaluate }, visible) => evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, value: ${!visible} });
  document.dispatchEvent(new Event('visibilitychange'))`);

async function ui(page, { record, report }) {
  const { cdp, evaluate } = page;
  for (const phone of [false, true]) {
    await resize(page, phone);
    for (let i = 0; i < 5; i++) {
      for (const cold of [true, false]) {
        const old = await evaluate('performance.timeOrigin');
        await cdp('Page.reload', { ignoreCache: cold });
        await until(() => evaluate(`performance.timeOrigin !== ${old} && !!document.querySelector('#list .row')`), Boolean, 'inbox', 30000);
        const elapsed = await evaluate('firstRows');
        console.log(phone ? 'phone' : 'desktop', i, cold ? 'cold' : 'warm', elapsed);
        record(cold ? 'cold' : 'warm', elapsed);
      }
      const measures = await evaluate(`(${interact})(${phone}, false)`);
      console.log('actions', measures);
      for (const [name, value] of Object.entries(measures)) record(name, value);
    }
    console.log(phone ? 'phone' : 'desktop');
    report();
    if (phone) await cdp('Emulation.setCPUThrottlingRate', { rate: 4 });
    // Rows per frame: a hard fling, then faster than a finger can go.
    for (const step of [2, 4, 10]) console.log('scroll', step, JSON.stringify(await page.longestTask(() => evaluate(`(${scroll})(${step})`))));
    if (phone) await cdp('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
  await resize(page, false);
  for (let i = 0; i < 5; i++) {
    const measures = await evaluate(`(${interact})(false, true)`);
    record('select + archive 200', measures['select + archive 200']);
  }
  report();
}

async function history(page, { google, db, accounts, call, record, report }) {
  const { evaluate } = page;
  const synced = db.prepare('SELECT account,history_id FROM sync');
  for (const n of [1, 100, 5000]) {
    for (let i = 0; i < 5; i++) {
      const subject = `Incoming ${n} pass ${i}`;
      // Spread the history burst over the same accounts being synced concurrently.
      // Add old mail too: the anchored row must remain inside the 3000-row inbox.
      for (let j = 0; j < n; j++) google.addMail({ account: accounts[j % 3], subject,
        date: Date.now() - (j ? 365 * 86400000 : 0), text: 'Updated schedule', labels: ['INBOX'] });
      await evaluate(`document.querySelector('#list').scrollTop = 950`);
      const anchor = await evaluate(`(async () => {
        await frame(); await frame();
        const list = document.querySelector('#list'), y = list.getBoundingClientRect().top;
        const row = [...list.querySelectorAll('.row')].find(r => r.getBoundingClientRect().top >= y + 28);
        window.arrivals = { count: 0, blanks: 0 };
        const off = await window.__TAURI__.event.listen('changed', () => arrivals.count++);
        const watcher = new MutationObserver(() => { if (!list.querySelector('.row')) arrivals.blanks++; });
        watcher.observe(list, { childList: true });
        window.stopWatching = () => { watcher.disconnect(); off(); };
        return [row.row.id, row.getBoundingClientRect().top];
      })()`);
      const points = new Map(accounts.map(a => [a, Number(google.historyId(a))]));
      const start = performance.now();
      await call('sync_now');
      await until(() => synced.all(), rows => rows.every(r => Number(r.history_id) >= points.get(r.account)), 'history burst', 600000);
      record(`history ${n}`, performance.now() - start);
      assert.equal(db.prepare('SELECT count(*) AS n FROM threads WHERE subject=?').get(subject).n, n);
      await until(() => evaluate(`import('/state.js').then(({S}) => S.rows[0].subject === '${subject}')`), Boolean, 'list refresh');
      const observation = await evaluate(`(() => {
        stopWatching();
        const r = [...document.querySelectorAll('#list .row')].find(r => r.row.id === '${anchor[0]}');
        return { ...arrivals, delta: r?.getBoundingClientRect().top - ${anchor[1]} };
      })()`);
      console.log(subject, observation);
      assert.equal(observation.blanks, 0);
      assert.ok(Math.abs(observation.delta) <= 1);
    }
    report();
  }
}

function usage(pid) {
  const dir = `/proc/${pid}`;
  const stat = readFileSync(join(dir, 'stat'), 'utf8').split(' ');
  const switches = new Map();
  for (const tid of readdirSync(join(dir, 'task'))) {
    try {
      const text = readFileSync(join(dir, 'task', tid, 'status'), 'utf8');
      switches.set(tid, Number(/^voluntary_ctxt_switches:\s+(\d+)/m.exec(text)[1]));
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return { cpu: (+stat[13] + +stat[14]) / 100, switches, rss: Number(stat[23]) * 4096 / 1048576 };
}

async function idle(page, host) {
  for (const hidden of [true, false]) {
    await show(page, !hidden);
    await until(host.streams, n => n === (hidden ? 0 : 1), 'stream visibility');
    const seconds = 60, before = usage(host.pid());
    await delay(seconds * 1000);
    const after = usage(host.pid());
    console.log('idle/hour', { hidden, cpu: (after.cpu - before.cpu) * 3600 / seconds,
      // Threads that ended meanwhile are not counted.
      voluntarySwitches: [...after.switches].reduce((n, [tid, v]) => n + v - (before.switches.get(tid) || 0), 0) * 3600 / seconds });
  }
}

function folderBytes(path) {
  if (!statSync(path, { throwIfNoEntry: false })) return 0;
  return readdirSync(path, { recursive: true, withFileTypes: true }).reduce((n, f) =>
    n + (f.isFile() ? statSync(join(f.parentPath, f.name)).size : 0), 0);
}

async function day(page, { host, db, google, call, accounts }) {
  const { cdp, evaluate } = page;
  await resize(page, true);
  const tick = Number(process.env.MAILVIEW_SCALE_TICK_MS || 20000 / 24);
  const counts = db.prepare('SELECT (SELECT count(*) FROM bodies) bodies, (SELECT count(*) FROM send_log) sends, (SELECT sum(size) FROM attachment_cache) attachments');
  const start = performance.now();
  let incoming = 0, archives = 0, sends = 0, searches = 0, breaks = 0, connects = 0;
  let last = host.now();
  for (let m = 1; m <= 1440; m++) {
    await delay(Math.max(0, start + m * tick - performance.now()));
    await host.advance(60000 - (host.now() - last));
    last = host.now();
    google.clockOffsetMs(last - Date.now());
    if (Math.floor(m * 300 / 1440) > incoming) {
      google.addMail({ account: accounts[incoming % 3], subject: `Daily notes ${incoming++}`, text: 'Meet at the workshop.' });
    }
    if (m % 24 === 0) {
      await evaluate(`(async () => {
        const { S } = await import('/state.js');
        const { act } = await import('/actions.js');
        await act('done', [S.rows[0]]);
      })()`);
      archives++;
    }
    if (m % 36 === 0) {
      const account = accounts[sends % 3], sendId = `day-${sends++}@example.org`;
      await call('send', { req: { account, from: account, to: 'review@example.com', subject: sendId,
        html: '<p>Looks good.</p>', sendId }, delayMs: 0 });
    }
    if (Math.floor(m * 200 / 1440) > searches) {
      const q = ['Lakeside', 'Workshop Lakeside', 'from:Editor17', 'absentword'][searches++ % 4];
      await evaluate(`(async () => {
        const { rowsReady } = await import('/list.js');
        const input = document.querySelector('#search');
        for (const q of ['${q}', '']) {
          input.value = q; input.dispatchEvent(new Event('input', {bubbles:true}));
          do { await frame(); } while (!rowsReady());
        }
      })()`);
    }
    if (m % 180 === 30) {
      await show(page, false);
      await until(host.streams, n => !n, 'closed SSE');
      await show(page, true);
      await until(host.streams, n => n === 1, 'phone reconnect');
      connects++;
    }
    if (m % 72 === 18) {
      await google.down(true);
      await call('sync_now');
      await delay(100);
      await google.down(false);
      breaks++;
    }
    if (m % 30 === 0) await call('sync_now');
    if (m % 60 === 0) await cdp('HeapProfiler.collectGarbage');
    const { usedSize } = await cdp('Runtime.getHeapUsage');
    const { nodes, jsEventListeners } = await cdp('Memory.getDOMCounters');
    const resources = await evaluate(`import('/state.js').then(({S}) => [S.cache.size,
      document.querySelectorAll('iframe').length, document.querySelectorAll('.toast-line').length])`);
    const files = readdirSync(join(host.home, 'data'));
    const wal = join(host.home, 'data/cache.db-wal');
    console.log('minute', m, JSON.stringify({ rss: +usage(host.pid()).rss.toFixed(1), heap: +(usedSize / 1048576).toFixed(1),
      nodes, jsEventListeners, streams: host.streams(), resources, wal: statSync(wal, { throwIfNoEntry: false })?.size || 0,
      files: files.length, disk: folderBytes(join(host.home, 'Library/Caches/Mailview/attachments')), ...counts.get() }));
  }
  await until(() => google.deliveries().length, n => n === sends, 'fake deliveries', 90000);
  console.log('day totals', { incoming, archives, sends, searches, connects, breaks });
  assert.deepEqual([incoming, archives, sends, searches, connects, breaks], [300, 60, 40, 200, 8, 20]);
}

export async function exercise(ctx) {
  process.env.MAILVIEW_PROOF_TIMEOUT_MIN ||= '75';
  const page = await browser(ctx.host);
  try {
    if (ctx.run('ui')) await ui(page, ctx);
    if (ctx.run('history')) await history(page, ctx);
    if (ctx.run('day')) await day(page, ctx);
    if (ctx.run('day') || ctx.run('idle')) await idle(page, ctx.host);
  } finally { await page.close(); }
}
