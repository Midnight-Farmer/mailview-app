import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rangeFromOffsets } from '../ui/grammar-map.js';

test('boundary stays in the node that owns the character', () => {
  assert.deepEqual(rangeFromOffsets([3, 3], 0, 3), {
    startIndex: 0, startOffset: 0, endIndex: 0, endOffset: 3,
  });
  assert.deepEqual(rangeFromOffsets([3, 3], 3, 6), {
    startIndex: 1, startOffset: 0, endIndex: 1, endOffset: 3,
  });
});

test('emoji is two UTF-16 units', () => {
  assert.deepEqual(rangeFromOffsets([1, 2, 1], 1, 3), {
    startIndex: 1, startOffset: 0, endIndex: 1, endOffset: 2,
  });
});
