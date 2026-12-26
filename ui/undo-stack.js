// Undo history for mail actions (archive, trash, label, snooze, mute, …). Pure: no DOM, no
// Gmail. app.js pushes one entry per action and does the undo itself.
//
// z (or the Undo button) undoes the newest entry; pressing again undoes the one before.
// The history keeps the last UNDO_MAX actions, each for UNDO_AGE: older undo could put back
// mail that changed since, so it is dropped.
// An entry that holds the only copy of a text leaves last, and a failed try starts its time again.
export const UNDO_MAX = 20;
export const UNDO_AGE = 10 * 60 * 1000;

const holdsText = u => ['drafts', 'unschedule', 'discard'].includes(u.kind);

export function createUndoStack({ max = UNDO_MAX, age = UNDO_AGE, now = () => Date.now() } = {}) {
  let items = [], count = 0;
  const prune = () => { const t = now(); items = items.filter(x => t - x.at < age); };
  return {
    // Adds an action. Returns the stored entry (with its time and label).
    push(entry) {
      prune();
      const e = { ...entry, at: now(), n: ++count, label: undoLabel(entry) };
      items.push(e);
      while (items.length > max) {
        const i = items.findIndex(x => x !== e && !holdsText(x));
        items.splice(i < 0 ? 0 : i, 1);
      }
      return e;
    },
    // Puts a taken action back at its old place, so newer actions stay before it. It keeps its
    // old time and is false when that is over, but the only copy of a text gets a new time.
    putBack(entry) {
      entry.label = undoLabel(entry);
      if (holdsText(entry)) entry.at = now();
      const i = items.findIndex(x => x.n > entry.n);
      items.splice(i < 0 ? items.length : i, 0, entry);
      prune();
      return items.includes(entry);
    },
    // Takes the newest action off the history, or null.
    pop() { prune(); return items.pop() || null; },
    peek() { prune(); return items[items.length - 1] || null; },
    size() { prune(); return items.length; },
    // When the oldest entry runs out (ms epoch), or 0 when empty. For a timer that hides the button.
    nextExpiry() { prune(); return items.length ? Math.min(...items.map(x => x.at)) + age : 0; },
    clear() { items = []; },
  };
}

// How many conversations (or drafts) one action touched.
export function undoCount(u) {
  if (!u) return 0;
  if (u.kind === 'drafts') return (u.saved || []).reduce((n, x) => n + ((x.items || []).length || 1), 0);
  if (u.kind === 'sort') return u.n || 0;
  if (u.kind === 'unschedule') return 1;
  return (u.done || u.list || u.prev || []).length;
}

const VERB = {
  done: 'marked done', undone: 'moved to inbox', trash: 'trashed', star: 'star changed', read: 'read changed',
  label: 'labeled', unlabel: 'label removed', mute: 'muted', snooze: 'snoozed', unsnooze: 'unsnoozed',
  drafts: 'deleted draft', unschedule: 'cancelled send', block: 'blocked', notify: 'notifications changed',
  sort: 'sort run', discard: 'discarded draft',
};

// Short words for the Undo button title: "marked done 3", "blocked pat@example.com", "sort run (4)".
export function undoLabel(u) {
  if (!u) return '';
  if (u.kind === 'block') return `blocked ${u.email || 'sender'}`;
  const verb = u.kind === 'label' && u.removed ? VERB.unlabel : VERB[u.kind] || u.kind;
  const n = undoCount(u);
  if (u.kind === 'sort') return n ? `sort run (${n})` : 'sort run';
  if (u.kind === 'drafts') return n > 1 ? `deleted ${n} drafts` : verb;
  return n ? `${verb} ${n}` : verb;
}
