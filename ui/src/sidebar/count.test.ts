import { describe, expect, it } from 'vitest';

import { shellCount } from './count';

describe('shellCount: what an entry draws for what the host says of its kind', () => {
  it.each([
    ['a number', { type: 'k8s:/pods', count: 1234 }, 1234],
    ['a kind with no object', { type: 'k8s:/pods', count: 0 }, 0],
    ['an estimate', { type: 'k8s:/pods', count: 89, approximate: true }, { value: 89, approximate: true }],
    ['a list that is being read', { type: 'k8s:/pods', reason: 'loading' }, null],
    ['a kind the person may not list', { type: 'k8s:/pods', reason: 'noAccess' }, null],
    ['a kind that nobody could count', { type: 'k8s:/pods', reason: 'unavailable' }, null],
    ['a number that a number cannot hold', { type: 'k8s:/pods', count: Number.MAX_SAFE_INTEGER + 1 }, null],
  ] as const)('%s', (_name, row, drawn) => {
    expect(shellCount(row)).toEqual(drawn);
  });
});
