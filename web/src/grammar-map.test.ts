import { describe, expect, it } from 'vitest'
import { rangeFromOffsets } from './grammar-map'

describe('rangeFromOffsets', () => {
  it('stays inside the first node when the span ends on the boundary', () => {
    expect(rangeFromOffsets([3, 3], 0, 3)).toEqual({
      startIndex: 0, startOffset: 0, endIndex: 0, endOffset: 3,
    })
  })

  it('starts the next node when the span begins on the boundary', () => {
    expect(rangeFromOffsets([3, 3], 3, 6)).toEqual({
      startIndex: 1, startOffset: 0, endIndex: 1, endOffset: 3,
    })
  })

  it('splits a span that crosses two nodes', () => {
    expect(rangeFromOffsets([3, 3], 2, 5)).toEqual({
      startIndex: 0, startOffset: 2, endIndex: 1, endOffset: 2,
    })
  })

  it('treats an emoji node as two UTF-16 units', () => {
    // "👋" is one character and length 2. "é" is length 1.
    expect(rangeFromOffsets([1, 2, 1], 1, 3)).toEqual({
      startIndex: 1, startOffset: 0, endIndex: 1, endOffset: 2,
    })
    expect(rangeFromOffsets([1, 2, 1], 3, 4)).toEqual({
      startIndex: 2, startOffset: 0, endIndex: 2, endOffset: 1,
    })
  })

  it('rejects a span past the nodes', () => {
    expect(rangeFromOffsets([2], 0, 3)).toBeNull()
    expect(rangeFromOffsets([], 0, 0)).toBeNull()
    expect(rangeFromOffsets([2], 2, 1)).toBeNull()
  })
})
