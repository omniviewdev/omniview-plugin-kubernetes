import { expect, it } from 'vitest';

import { beginningOf } from './readme';

const MOST = 384 * 1024;

it('cuts a long readme at the end of a line, and one that is a single long line inside of it', () => {
  expect(beginningOf('# Web\n')).toBe('# Web\n');
  expect(beginningOf(`${'a'.repeat(MOST - 10)}\n${'b'.repeat(100)}`)).toBe('a'.repeat(MOST - 10));
  expect(beginningOf(`# Web\n${'a'.repeat(MOST)}`)).toHaveLength(MOST);
});
