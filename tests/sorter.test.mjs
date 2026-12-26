// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ruleWords, ruleWhen, prettyRegex, fromName, fromEmail, layerText, actionText, runTitle, ago, movedCount, keepInstruction, labelShort } from '../ui/sorter-model.js';

test('rules read as plain words', () => {
  assert.equal(ruleWords({ name: 'x', match: { fromDomain: 'harborbank.test' }, label: 'Mailview/Banking', archive: true }),
    'Mail from anyone at harborbank.test: label it Banking and archive it.');
  assert.equal(ruleWords({ match: { fromAddress: 'lee@example.com' }, label: 'Mailview/Needs you', archive: false }),
    'Mail from lee@example.com: keep it in the inbox with the label Needs you.');
  assert.equal(ruleWhen({ match: { gmailCategory: 'CATEGORY_PROMOTIONS', knownContact: false } }), "Mail in Gmail's Promotions tab, from people you never wrote to");
  assert.equal(ruleWhen({ match: { gmailCategory: 'social' } }), "Mail in Gmail's Social tab");
  assert.equal(ruleWhen({ match: { hasListUnsubscribe: true }, account: 'ops@example.org' }), 'Mail with an unsubscribe link (only ops@example.org)');
  assert.equal(ruleWhen({ match: {} }), 'Mail that matches nothing');
});

test('subject patterns read without regex marks', () => {
  assert.equal(prettyRegex('(?i)security alert|new sign-in'), '“security alert” or “new sign-in”');
  assert.equal(prettyRegex('(?i)\\b(invoice|receipt)\\b'), '“invoice” or “receipt”');
});

test('senders, layers and actions', () => {
  assert.equal(fromName('Pat Rivera <pat@example.com>'), 'Pat Rivera');
  assert.equal(fromName('"Rivera, Pat" <pat@example.com>'), 'Rivera, Pat');
  assert.equal(fromName('<pat@example.com>'), 'pat@example.com');
  assert.equal(fromName('pat@example.com'), 'pat@example.com');
  assert.equal(fromEmail('Pat <Pat@Example.com>'), 'pat@example.com');
  assert.equal(layerText({ layer: 'model', confidence: 0.934 }), 'Model 93%');
  assert.equal(layerText({ layer: 'Promotions' }), 'Rule: Promotions');
  assert.equal(actionText({ action: 'archive', label: 'Mailview/News' }), 'Archived · News');
  assert.equal(actionText({ action: 'label', label: 'Mailview/Needs you' }), 'Kept · Needs you');
  assert.equal(labelShort('Mailview/Cold sales'), 'Cold sales');
  assert.equal(keepInstruction('Lee <Lee@example.com>'), 'always keep mail from lee@example.com in the inbox');
});

test('runs: title, time, still moved', () => {
  assert.equal(runTitle({ kind: 'auto' }), 'New mail');
  assert.equal(runTitle({ kind: 'rule' }), 'New rule applied');
  const now = 1_800_000_000_000;
  assert.equal(ago(now - 10_000, now), 'just now');
  assert.equal(ago(now - 12 * 60_000, now), '12 min ago');
  assert.equal(ago(now - 3 * 3600_000, now), '3 h ago');
  const run = { items: [{ putBack: false }, { putBack: true }, { putBack: false }] };
  assert.equal(movedCount(run), 2);
  assert.equal(movedCount({ ...run, undone: true }), 0);
});
