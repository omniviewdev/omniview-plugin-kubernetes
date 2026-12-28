import { dateFromInstant } from '@omniviewdev/kit';

/** An instant as a person reads a moment: the date and the time to the second, in the viewer's zone or in the IANA zone given. Text that is not an instant is returned as it is, so a bad value is seen and never hidden. */
export function momentText(instant: string, timeZone?: string): string {
  const date = dateFromInstant(instant);
  if (Number.isNaN(date.getTime())) {
    return instant;
  }

  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium', ...(timeZone === undefined ? {} : { timeZone }) }).format(date);
}
