import { useSyncExternalStore } from 'react';

import { useNow } from '../../overview/useNow';

// The clock of a count that is drawn as the end of an axis or as a line on it (how long a container has been starting, how long a Pod has not been ready). It is read by one timer, and only while there is something to count and the window is shown: nothing waits in
// a section that does not count, and a window that is hidden is not drawn on. The timer is the overview's (`useNow`): it is armed for the next reading, never for every one.

/** The least a clock waits between two readings: nobody reads a count faster than the second. */
const LEAST = 1_000;

/** The most it waits: a count that old is read to the half minute. */
const MOST = 30_000;

/** The width of the lane the count is drawn on, in px, that one reading moves it a pixel of at most. */
const LANE = 300;

/** How long to wait before the clock is read again, for a count that is `elapsed` ms old: a pixel of the axis it is drawn on, in whole seconds, between the least and the most. */
export function stepOf(elapsed: number): number {
  return Math.min(MOST, Math.max(LEAST, Math.round(elapsed / LANE / 1_000) * 1_000));
}

const subscribe = (notify: () => void): (() => void) => {
  document.addEventListener('visibilitychange', notify);
  return () => {
    document.removeEventListener('visibilitychange', notify);
  };
};

const shown = (): boolean => document.visibilityState !== 'hidden';
const alwaysShown = (): boolean => true;

/** No instant to read the clock at again: nothing is counted, or nobody looks. */
const NEVER = (): undefined => undefined;

/**
 * The time now, in epoch milliseconds, kept current while `since` (the epoch milliseconds a count began at) is given and the window is shown, and no longer: with no `since` there is no timer. A window that was hidden reads the time again as it is
 * shown, not from where it stopped.
 */
export function useClock(since: number | undefined): number {
  const visible = useSyncExternalStore(subscribe, shown, alwaysShown);
  return useNow(since === undefined || !visible ? NEVER : (now) => now + stepOf(now - since));
}
