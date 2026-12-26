// UTF-16 span → text-node indexes. Keep in step with web/src/grammar-map.ts.

export function rangeFromOffsets(lengths, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return null;
  if (lengths.length === 0 || lengths.some(n => !Number.isInteger(n) || n < 0)) return null;
  const total = lengths.reduce((sum, n) => sum + n, 0);
  if (end > total) return null;

  const locateStart = offset => {
    let left = offset;
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i];
      if (left < n || i === lengths.length - 1) return { index: i, offset: Math.min(left, n) };
      left -= n;
    }
    return { index: 0, offset: 0 };
  };

  const locateEnd = offset => {
    let left = offset;
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i];
      if (left <= n) return { index: i, offset: left };
      left -= n;
    }
    const last = lengths.length - 1;
    return { index: last, offset: lengths[last] };
  };

  const a = locateStart(start);
  const b = locateEnd(end);
  return { startIndex: a.index, startOffset: a.offset, endIndex: b.index, endOffset: b.offset };
}
