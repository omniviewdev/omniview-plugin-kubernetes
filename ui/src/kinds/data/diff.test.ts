import { describe, expect, it } from 'vitest';

import { diffLines } from './diff';

describe('how many lines a change adds and removes', () => {
  it.each([
    ['nothing changed', 'a\nb\n', 'a\nb\n', 0, 0],
    ['a line replaced', 'a\nb\nc\n', 'a\nx\nc\n', 1, 1],
    ['lines added at the end', 'a\n', 'a\nb\nc\n', 2, 0],
    ['lines removed from the start', 'a\nb\nc\n', 'c\n', 0, 2],
    ['a block moved', 'a\nb\nc\nd\n', 'c\nd\na\nb\n', 2, 2],
    ['from empty', '', 'a\nb', 2, 0],
    ['to empty', 'a\nb', '', 0, 2],
    ['a final newline alone is not a line', 'a', 'a\n', 0, 0],
    ['line ends alone are not a change', 'a\r\nb', 'a\nb', 0, 0],
    ['a blank line added in the middle', 'a\nb', 'a\n\nb', 1, 0],
  ])('%s', (_what, before, after, added, removed) => {
    expect(diffLines(before, after)).toEqual({ added, removed });
  });

  it('finds the shortest script, as a comparison of every pair would', () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    const text = () => Array.from({ length: next() % 9 }, () => String.fromCharCode(97 + (next() % 4))).join('\n');
    for (let run = 0; run < 200; run += 1) {
      const before = text();
      const after = text();
      const left = before === '' ? [] : before.split('\n');
      const right = after === '' ? [] : after.split('\n');
      // the longest common subsequence by the table
      const table = Array.from({ length: left.length + 1 }, () => new Array<number>(right.length + 1).fill(0));
      for (let i = left.length - 1; i >= 0; i -= 1) {
        for (let j = right.length - 1; j >= 0; j -= 1) {
          table[i]![j] = left[i] === right[j] ? (table[i + 1]![j + 1] ?? 0) + 1 : Math.max(table[i + 1]![j] ?? 0, table[i]![j + 1] ?? 0);
        }
      }

      const common = table[0]![0] ?? 0;
      expect(diffLines(before, after), `${JSON.stringify(before)} -> ${JSON.stringify(after)}`).toEqual({ added: right.length - common, removed: left.length - common });
    }
  });

  it('counts a text too different to compare cheaply whole', () => {
    const before = Array.from({ length: 2500 }, (_, at) => `a${String(at)}`).join('\n');
    const after = Array.from({ length: 2500 }, (_, at) => `b${String(at)}`).join('\n');
    expect(diffLines(before, after)).toEqual({ added: 2500, removed: 2500 });
  });
});
