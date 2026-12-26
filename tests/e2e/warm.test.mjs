// MAILVIEW_BIN=/path/to/testkit/mailview node --test tests/e2e/warm.test.mjs
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { account, fixture, skip, until } from './harness.mjs';

for (const enabled of [false, true]) {
  test(`older inbox bodies arrive once, then the core is quiet (file prefetch ${enabled ? 'on' : 'off'})`, { skip }, async t => {
    const { google, core } = await fixture(t);
    const ids = Array.from({ length: 60 }, (_, i) => google.addMail({ account, labels: ['INBOX'], subject: `Plan ${i}`,
      text: `Bring sample ${i}`, date: Date.now() - (i + 1) * 60_000 }).threadId);
    const broken = ids[45];
    google.faults([{ path: `/threads/${broken}$`, format: 'full', action: 'status', code: 404, times: 1000 }]);
    const host = await core({ config: { attachmentCache: { enabled } } });
    const call = await host.pair();
    const db = new DatabaseSync(join(host.home, 'data/cache.db'));
    t.after(() => db.close());
    const bodies = db.prepare('SELECT count(*) AS n FROM bodies');
    const full = id => google.requests().filter(r => r.format === 'full' && r.path.endsWith(`/threads/${id}`)).length;
    async function pass() {
      const seen = google.requests().filter(r => r.path.endsWith('/history')).length;
      await call('sync_now');
      await until(() => google.requests().filter(r => r.path.endsWith('/history')).length, n => n > seen, 'sync pass', 30_000);
      await delay(150);
    }
    await until(() => db.prepare('SELECT count(*) AS n FROM sync').get().n, Boolean, 'first sync', 30_000);
    await until(async () => { await pass(); return bodies.get().n; }, n => n === 59, 'older bodies', 25_000);
    // A refused body is tried a few times, no more.
    for (let i = 0; i < 4; i++) await pass();
    assert.equal(full(broken), 3);
    for (const id of ids) if (id !== broken) assert.equal(full(id), 1, id);

    const quiet = google.requests().length;
    for (let i = 0; i < 4; i++) await pass();
    assert.deepEqual(google.requests().slice(quiet).filter(r => !r.path.endsWith('/history')), []);

    google.addMail({ account, threadId: ids[50], labels: ['INBOX'], subject: 'Plan 50', text: 'A reply' });
    await until(async () => { await pass(); return full(ids[50]); }, n => n === 2, 'the changed body');
    for (let i = 0; i < 3; i++) await pass();
    assert.equal(full(ids[50]), 2);
  });
}
