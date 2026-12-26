import { expect, it } from 'vitest';

import { countWord, emptyState, graspOf, type Grasp } from './grasp';

const none = { kind: 'empty', title: 'No Helm releases' } as const;

it('says a plain number and "none" only where all is known', () => {
  const all: readonly Grasp[] = ['known', 'partly', 'reading', 'unread', 'denied'];
  expect(all.map(grasp => countWord(grasp, 0, 'release'))).toEqual(['0 releases', 'Not known', 'Loading…', 'Not known', 'No access']);
  expect(all.map(grasp => countWord(grasp, 5, 'release'))).toEqual(['5 releases', ...Array.from({ length: 4 }, () => '5 releases known')]);
  expect(all.filter(grasp => emptyState(grasp, none) === none)).toEqual(['known']);
});
it('knows the whole only from all of its parts', () => {
  expect(graspOf(['known', 'known'])).toBe('known');
  expect(graspOf(['known', 'unread'])).toBe('partly');
  expect(graspOf(['known', 'reading'])).toBe('reading');
  expect(graspOf(['denied', 'denied'])).toBe('denied');
  expect(graspOf(['denied', 'unread'])).toBe('unread');
  expect(graspOf([])).toBe('unread');
});
