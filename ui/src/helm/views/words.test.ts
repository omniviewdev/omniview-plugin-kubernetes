import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The log dock of the window tells the time of this computer. A page beside it that tells another one makes two moments of one.
describe('the time on a page', () => {
  let words: typeof import('./words');
  beforeAll(async () => { vi.stubEnv('TZ', 'Asia/Kolkata'); vi.resetModules(); words = await import('./words'); });
  afterAll(() => { vi.unstubAllEnvs(); });

  it('is the one of this computer, and its tip has it in UTC', () => {
    expect(words.clock('2026-12-23T19:10:05Z')).toBe('00:40');
    expect(words.clock('2026-12-23T19:10:05Z', true)).toBe('00:40:05');
    expect(words.utc('2026-12-23T19:10:05Z')).toBe('23 Dec 2026, 19:10:05 UTC');
  });

  it('names the day where that is another one here', () => {
    expect(words.absolute('2026-12-23T18:00:00Z', '2026-12-23T19:10:00Z')).toBe('23 Dec 2026, 23:30');
    expect(words.absolute('2026-12-23T19:00:00Z', '2026-12-24T17:00:00Z')).toBe('00:30');
    expect(words.interval('2026-12-23T19:10:05Z', '2026-12-23T19:10:09Z')).toBe('00:40:05 – 00:40:09');
  });

  it.each([['2026-12-20T00:00:00Z', '5 days'], ['2025-12-26T00:00:00Z', '364 days'], ['2025-12-25T00:00:00Z', '1 year'], ['2022-09-02T00:00:00Z', '4 years']])('has an age in its largest whole unit: %s', (at, text) => {
    expect(words.age(at, '2026-12-25T00:00:00Z').replace('\u00a0', ' ')).toBe(text);
  });
});
