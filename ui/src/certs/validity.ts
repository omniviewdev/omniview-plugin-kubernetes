import type { StatusRole } from '@omniviewdev/kit';

// What the validity of a certificate means NOW. The backend says the two instants and nothing of the clock; the page judges them against its own, and the clock moves (`useNow`: the page looks again at each instant `nextChange` names). A certificate
// that ends in less than thirty days is a warning: the person who sees "expires soon" has time to renew it.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A certificate that ends within this span from now is expiring. */
export const WARN_BEFORE_MS = 30 * DAY;

export type ValidityState = 'valid' | 'expiring' | 'expired' | 'notYetValid';

export type Validity = {
  readonly state: ValidityState;
  /** The span to the end of the validity: negative once it is over. */
  readonly remaining: number;
};

/** A certificate is valid from `notBefore` through `notAfter`, both included (RFC 5280, 4.1.2.5). */
export function validityOf(notBefore: number, notAfter: number, now: number): Validity {
  const remaining = notAfter - now;
  if (now < notBefore) {
    return { state: 'notYetValid', remaining };
  }

  if (remaining < 0) {
    return { state: 'expired', remaining };
  }

  return { state: remaining < WARN_BEFORE_MS ? 'expiring' : 'valid', remaining };
}

/** The glyph and tone of each state: a state that is not good is never colour alone (the word is beside it). */
export const VALIDITY_ROLES: Readonly<Record<ValidityState, StatusRole>> = {
  valid: 'healthy',
  expiring: 'attention',
  expired: 'error',
  notYetValid: 'progress',
};

export const VALIDITY_WORDS: Readonly<Record<ValidityState, string>> = {
  valid: 'Valid',
  expiring: 'Expires soon',
  expired: 'Expired',
  notYetValid: 'Not yet valid',
};

/** A span in the unit a person reads it in: minutes below an hour, hours below two days, days below ninety, months below two years, then years. */
export function spanWords(span: number): string {
  const magnitude = Math.abs(span);
  if (magnitude < MINUTE) {
    return 'less than a minute';
  }

  const [size, one] =
    magnitude < HOUR ? [MINUTE, 'minute']
    : magnitude < 2 * DAY ? [HOUR, 'hour']
    : magnitude < 90 * DAY ? [DAY, 'day']
    : magnitude < 730 * DAY ? [30 * DAY, 'month']
    : [365 * DAY, 'year'];
  const number = Math.floor(magnitude / size);
  return `${String(number)} ${one}${number === 1 ? '' : 's'}`;
}

/** What the validity says in a line: `Expires in 12 days`, `Expired 3 months ago`, `Valid from ...` is the date's to say. */
export function validityLine({ state, remaining }: Validity, notBefore: number, now: number): string {
  switch (state) {
    case 'notYetValid':
      return `Valid in ${spanWords(notBefore - now)}`;
    case 'expired':
      return `Expired ${spanWords(remaining)} ago`;
    case 'expiring':
    case 'valid':
      return `Expires in ${spanWords(remaining)}`;
  }
}

/** The worst state among several, for what stands for a whole chain: expired, then not yet valid, then expiring. */
export function worstState(states: readonly ValidityState[]): ValidityState {
  const order: readonly ValidityState[] = ['expired', 'notYetValid', 'expiring'];
  return order.find((state) => states.includes(state)) ?? 'valid';
}

/** How often the words that count a span are made again: the page says `in 3 minutes` and must not say it for an hour. */
const REFRESH_MS = MINUTE;

/** The first instant after `now` at which a state turns, or at which the words are made again. */
export function nextChange(periods: ReadonlyArray<{ readonly notBefore: number; readonly notAfter: number }>, now: number): number | undefined {
  if (periods.length === 0) {
    return undefined;
  }

  const turns = periods.flatMap(({ notBefore, notAfter }) => [notBefore, notAfter - WARN_BEFORE_MS + 1, notAfter + 1]).filter((at) => at > now);
  return Math.min(now + REFRESH_MS, ...turns);
}

/** An instant as a person reads it, in the time zone given (the person's own by default): `Jan 1, 2025, 12:00:00 AM UTC`. An instant that is no date (past what a date holds) says so. */
export function instantWords(at: number, { locale, timeZone }: { readonly locale?: string; readonly timeZone?: string } = {}): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) {
    return 'Not a date';
  }

  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'long', ...(timeZone === undefined ? {} : { timeZone }) }).format(date);
}
