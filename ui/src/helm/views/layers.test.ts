import { expect, it } from 'vitest';

import { reachOf } from './layers';

it('reaches both ways from a card in a circle', () => {
  const lines = [['a', 'b'], ['b', 'c'], ['c', 'a'], ['d', 'c'], ['x', 'y']].map(([from, to]) => ({ id: `${from}>${to}`, from: from!, to: to! }));
  expect([...reachOf(lines, 'a')].sort()).toEqual(['a', 'b', 'c', 'd']);
});
