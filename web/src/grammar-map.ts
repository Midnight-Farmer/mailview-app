/** A UTF-16 span mapped onto a list of text-node lengths. End offsets are exclusive. */

export type MappedRange = {
  startIndex: number
  startOffset: number
  endIndex: number
  endOffset: number
}

/**
 * Map a UTF-16 span onto text nodes. `lengths[i]` is the UTF-16 length of node i
 * (an emoji is 2). The span is end-exclusive. A boundary belongs to the node
 * that contains the character for `start`, and to the end of the previous
 * character for `end`, so a span that covers only the first node does not
 * leak into the next one.
 */
export function rangeFromOffsets(lengths: number[], start: number, end: number): MappedRange | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return null
  if (lengths.length === 0 || lengths.some(n => !Number.isInteger(n) || n < 0)) return null
  const total = lengths.reduce((sum, n) => sum + n, 0)
  if (end > total) return null

  const locateStart = (offset: number) => {
    let left = offset
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i]
      if (left < n || i === lengths.length - 1) return { index: i, offset: Math.min(left, n) }
      left -= n
    }
    return { index: 0, offset: 0 }
  }

  const locateEnd = (offset: number) => {
    let left = offset
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i]
      if (left <= n) return { index: i, offset: left }
      left -= n
    }
    const last = lengths.length - 1
    return { index: last, offset: lengths[last] }
  }

  const a = locateStart(start)
  const b = locateEnd(end)
  return { startIndex: a.index, startOffset: a.offset, endIndex: b.index, endOffset: b.offset }
}
