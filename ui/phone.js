// History holds only the depth. A button can close a sheet and open another
// before history.go finishes. Wait for its pop before adding any new entries.
export function createLayers({ push, go }) {
  let depth = 0, pending = false, layers = [];
  function sync() {
    if (pending) return;
    if (layers.length < depth) {
      pending = true;
      go(layers.length - depth);
    } else while (depth < layers.length) push(++depth);
  }
  return {
    set(next) { layers = next; sync(); },
    pop(to) {
      const closing = pending ? [] : layers.splice(to).reverse();
      depth = to; pending = false;
      for (const close of closing) close();
      sync();
    },
  };
}

// Give diagonal drags to vertical scrolling. A slow short drag never commits.
export function dragAxis(dx, dy) {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 9) return '';
  return Math.abs(dx) > Math.abs(dy) * 1.4 ? 'x' : 'y';
}
export function swipeAction(dx, velocity, width, snoozed) {
  if (Math.abs(dx) < width * .35 && !(Math.abs(dx) > 40 && Math.sign(dx) * velocity > .55)) return null;
  return dx < 0 ? 'snooze' : snoozed ? 'undone' : 'done';
}

// Gmail changes labelIds on read, star, etc. Draft state, unlike those labels,
// affects the available controls. Compare bodies directly, without serializing mail.
export function sameMessages(a, b) {
  return a.messages.length === b.messages.length && a.messages.every((m, i) => {
    const n = b.messages[i];
    return m.id === n.id && m.html === n.html && m.subject === n.subject && m.snippet === n.snippet &&
      m.from === n.from && m.to === n.to && m.cc === n.cc && m.date === n.date &&
      m.listUnsubscribe === n.listUnsubscribe && !!m.labelIds?.includes('DRAFT') === !!n.labelIds?.includes('DRAFT') &&
      JSON.stringify(m.attachments) === JSON.stringify(n.attachments) && JSON.stringify(m.invite) === JSON.stringify(n.invite);
  });
}
