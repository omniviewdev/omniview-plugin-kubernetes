import { describe, expect, it } from 'vitest';

import { isUnavailable } from './unavailable';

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
