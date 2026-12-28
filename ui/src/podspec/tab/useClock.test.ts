import { describe, expect, it } from 'vitest';

import { stepOf } from './useClock';

// A clock that is drawn as the end of an axis moves a pixel of the axis, and no more, between two readings: a minute-old count is read every second, a day-old one every half minute. The step is a whole number of seconds, never under a
// second (nobody reads a clock faster) and never over thirty (a person who looks at a count that old wants it to be right to the half minute).

describe('how long a clock waits between two readings of the time', () => {
  it.each([
    [0, 1_000],
    [4 * 60_000, 1_000],
    [10 * 60_000, 2_000],
    [60 * 60_000, 12_000],
    [24 * 3_600_000, 30_000],
  ])('is, for a count of %d ms, %d ms', (elapsed, step) => {
    expect(stepOf(elapsed)).toBe(step);
  });
});
