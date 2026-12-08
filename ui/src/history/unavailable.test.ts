import { describe, expect, it } from 'vitest';

import { RETRY_FIRST_MS, RETRY_LONGEST_MS, isUnavailable, retryDelay } from './unavailable';

describe('what the host says when it is not reading a kind just now', () => {
  it('is the code UNAVAILABLE, as the host sends it, and no other answer', () => {
    expect(isUnavailable({ code: 'UNAVAILABLE', title: 'Unavailable', message: 'Not read just now.' })).toBe(true);
    expect(isUnavailable({ code: 'NOT_FOUND', title: 'Not found', message: 'Nothing is recorded.' })).toBe(false);
    expect(isUnavailable({ code: 'TIMEOUT', title: 'Timed out', message: 'Too slow.' })).toBe(false);
    expect(isUnavailable(new Error('The history could not be read.'))).toBe(false);
    expect(isUnavailable(Object.assign(new Error('The read was cancelled.'), { name: 'AbortError' }))).toBe(false);
    expect(isUnavailable(undefined)).toBe(false);
  });
});

describe('how long to wait before asking again', () => {
  it('doubles from two seconds, and stays at fifteen', () => {
    expect([1, 2, 3, 4, 5, 20].map(retryDelay)).toEqual([2000, 4000, 8000, 15_000, 15_000, 15_000]);
    expect(retryDelay(1)).toBe(RETRY_FIRST_MS);
    expect(retryDelay(99)).toBe(RETRY_LONGEST_MS);
  });
});
