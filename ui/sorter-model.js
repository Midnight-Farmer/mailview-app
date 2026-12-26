// Sorter panel words. Pure so tests can run it under Node. No DOM.

const TABS = { CATEGORY_PROMOTIONS: 'Promotions', CATEGORY_SOCIAL: 'Social', CATEGORY_UPDATES: 'Updates', CATEGORY_FORUMS: 'Forums', CATEGORY_PERSONAL: 'Primary' };

export const labelShort = l => String(l || '').replace(/^Mailview\//, '');

/** "(?i)\bsecurity alert|new sign-in" -> "security alert" or "new sign-in" */
export function prettyRegex(re) {
  const parts = String(re || '').replace(/^\(\?i\)/, '').replace(/\\b/g, '').replace(/^\((.*)\)$/, '$1').split('|').map(s => s.trim()).filter(Boolean);
  return parts.map(p => `“${p}”`).join(' or ');
}

/** Who the rule is for, in plain words. */
export function ruleWhen(rule) {
  const m = (rule && rule.match) || {}, parts = [];
  if (m.fromAddress) parts.push(`from ${m.fromAddress}`);
  if (m.fromDomain) parts.push(`from anyone at ${m.fromDomain}`);
  if (m.subjectRegex) parts.push(`with ${prettyRegex(m.subjectRegex)} in the subject`);
  if (m.gmailCategory) {
    const c = String(m.gmailCategory).toUpperCase().replace(/^(?!CATEGORY_)/, 'CATEGORY_');
    parts.push(`in Gmail's ${TABS[c] || m.gmailCategory} tab`);
  }
  if (m.knownContact === false) parts.push('from people you never wrote to');
  if (m.knownContact === true) parts.push('from people you wrote to');
  if (m.hasListUnsubscribe === true) parts.push('with an unsubscribe link');
  if (m.hasListUnsubscribe === false) parts.push('with no unsubscribe link');
  let s = 'Mail ' + (parts.join(', ') || 'that matches nothing');
  if (rule && rule.account) s += ` (only ${rule.account})`;
  return s;
}

/** What the rule does. */
export const ruleDo = rule => rule && rule.archive ? `label it ${labelShort(rule.label)} and archive it` : `keep it in the inbox with the label ${labelShort(rule && rule.label)}`;
export const ruleWords = rule => `${ruleWhen(rule)}: ${ruleDo(rule)}.`;

/** "Pat Rivera <pat@x.com>" -> "Pat Rivera"; a bare address stays. */
export function fromName(from) {
  const s = String(from || '').trim();
  const m = s.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
  if (m) return m[1].trim() || m[2];
  return s;
}
export function fromEmail(from) {
  const s = String(from || '');
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim().toLowerCase();
}

/** Which layer moved it: a rule by name, or the model with its confidence. */
export function layerText(it) {
  if (it.layer === 'model') {
    const pct = typeof it.confidence === 'number' ? ` ${Math.round(it.confidence * 100)}%` : '';
    return `Model${pct}`;
  }
  return `Rule: ${it.layer || 'rule'}`;
}

/** What happened to the conversation. */
export const actionText = it => it.action === 'archive' ? `Archived · ${labelShort(it.label)}` : `Kept · ${labelShort(it.label)}`;

export const runTitle = run => ({ auto: 'New mail', manual: 'Sort inbox now', rule: 'New rule applied' })[run.kind] || 'Sort run';

/** The log lists only changed conversations, not the number scanned. */
export function runSummary(run) {
  const n = run.items.length;
  const kind = run.kind === 'auto' ? 'new ' : run.kind === 'manual' ? 'inbox ' : '';
  const what = `${n} ${kind}conversation${n === 1 ? '' : 's'}`;
  if (run.undone) return `Undid sorting for ${what}`;
  if (run.kind === 'rule') return `Applied a rule to ${what}`;
  return `Sorted ${what}`;
}

/** "just now", "12 min ago", "3 h ago", then a date. */
export function ago(ms, now = Date.now()) {
  const d = Math.max(0, now - ms), m = Math.round(d / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Moved threads still out of place: not put back and the run not undone. */
export const movedCount = run => run.undone ? 0 : (run.items || []).filter(it => !it.putBack).length;

/** Text to prefill "Tell the sorter" after a put back. */
export const keepInstruction = from => `always keep mail from ${fromEmail(from)} in the inbox`;
