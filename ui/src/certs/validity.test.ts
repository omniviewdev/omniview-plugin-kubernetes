import { describe, expect, it } from 'vitest';

import { instantWords, nextChange, spanWords, validityLine, validityOf, WARN_BEFORE_MS, worstState } from './validity';

// What the validity of a certificate means at an instant. Every instant here is given: nothing reads the clock.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FROM = Date.UTC(2026, 0, 1);
const TO = Date.UTC(2027, 0, 1);

describe('the state at an instant', () => {
  it('is not valid yet before the first instant, and valid at it', () => {
    expect(validityOf(FROM, TO, FROM - 1).state).toBe('notYetValid');
    expect(validityOf(FROM, TO, FROM).state).toBe('valid');
  });

  it('is valid through the last instant, and expired after it (both ends are included)', () => {
    expect(validityOf(FROM, TO, TO).state).toBe('expiring');
    expect(validityOf(FROM, TO, TO + 1).state).toBe('expired');
  });

  it('warns for the thirty days before the end, and not at thirty days exactly', () => {
    expect(validityOf(FROM, TO, TO - WARN_BEFORE_MS).state).toBe('valid');
    expect(validityOf(FROM, TO, TO - WARN_BEFORE_MS + 1).state).toBe('expiring');
    expect(validityOf(FROM, TO, TO - 29 * DAY).state).toBe('expiring');
  });

  it('says how long remains, negative once it is over', () => {
    expect(validityOf(FROM, TO, TO - 5 * DAY).remaining).toBe(5 * DAY);
    expect(validityOf(FROM, TO, TO + 2 * DAY).remaining).toBe(-2 * DAY);
  });

  it('a certificate whose end is before its start is not valid before its start', () => {
    expect(validityOf(TO, FROM, FROM + DAY).state).toBe('notYetValid');
  });
});

describe('the words', () => {
  it.each([
    [30_000, 'less than a minute'],
    [MINUTE, '1 minute'],
    [59 * MINUTE, '59 minutes'],
    [HOUR, '1 hour'],
    [47 * HOUR, '47 hours'],
    [2 * DAY, '2 days'],
    [89 * DAY, '89 days'],
    [90 * DAY, '3 months'],
    [729 * DAY, '24 months'],
    [730 * DAY, '2 years'],
    [-3 * DAY, '3 days'],
  ])('a span of %s ms is %s', (span, words) => {
    expect(spanWords(span)).toBe(words);
  });

  it('says when it ends, when it ended and when it begins', () => {
    expect(validityLine(validityOf(FROM, TO, TO - 12 * DAY), FROM, TO - 12 * DAY)).toBe('Expires in 12 days');
    expect(validityLine(validityOf(FROM, TO, TO + 3 * DAY), FROM, TO + 3 * DAY)).toBe('Expired 3 days ago');
    expect(validityLine(validityOf(FROM, TO, FROM - 2 * HOUR), FROM, FROM - 2 * HOUR)).toBe('Valid in 2 hours');
  });

  it('an instant is written in the zone and the language it is asked in', () => {
    // The separators between the parts are the ICU's to choose; the parts are not.
    expect(instantWords(Date.UTC(2026, 11, 14, 20, 30), { locale: 'en-US', timeZone: 'UTC' })).toMatch(/^Dec 14, 2026\D+8:30:00\sPM UTC$/u);
    expect(instantWords(Date.UTC(2026, 11, 14, 20, 30), { locale: 'en-US', timeZone: 'America/Chicago' })).toMatch(/^Dec 14, 2026\D+2:30:00\sPM CST$/u);
  });

  it('an instant past what a date holds says so', () => {
    expect(instantWords(8.64e15 + 1, { locale: 'en-US', timeZone: 'UTC' })).toBe('Not a date');
  });
});

describe('the worst of several', () => {
  it('is the one a person acts on first', () => {
    expect(worstState(['valid', 'expiring', 'expired'])).toBe('expired');
    expect(worstState(['valid', 'notYetValid', 'expiring'])).toBe('notYetValid');
    expect(worstState(['valid', 'expiring'])).toBe('expiring');
    expect(worstState(['valid'])).toBe('valid');
    expect(worstState([])).toBe('valid');
  });
});

describe('when the page looks again', () => {
  const period = { notBefore: FROM, notAfter: TO };

  it('has no instant when there is nothing to judge', () => {
    expect(nextChange([], FROM)).toBeUndefined();
  });

  it('is the next minute, for the words that count a span, when no state turns before', () => {
    expect(nextChange([period], FROM + 10 * DAY)).toBe(FROM + 10 * DAY + MINUTE);
  });

  it('is the instant a state turns when that comes first', () => {
    expect(nextChange([period], TO - WARN_BEFORE_MS - 10_000)).toBe(TO - WARN_BEFORE_MS + 1);
    expect(nextChange([period], TO - 20_000)).toBe(TO + 1);
    expect(nextChange([period], FROM - 5000)).toBe(FROM);
  });

  it('never names an instant that has passed, for any certificate of several', () => {
    const now = TO + 5 * DAY;
    expect(nextChange([period, { notBefore: FROM, notAfter: TO + 10 * DAY }], now)).toBe(now + MINUTE);
  });
});
