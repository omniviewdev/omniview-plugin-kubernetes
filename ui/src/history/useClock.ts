import { useEffect, useState } from 'react';

/**
 * The clock a tab reads by, in milliseconds: the instant it was mounted at, and again every `ms` while `running`. A tab that follows the live state asks the history again whenever the clock moves, and one that is looking at the past
 * stops the clock, so nothing it shows changes under the person's eye. The timer is the page's own and goes with it.
 */
export function useClock(ms: number, running: boolean, read: () => number = Date.now): number {
  const [now, setNow] = useState(read);
  useEffect(() => {
    if (!running) {
      return undefined;
    }

    const timer = setInterval(() => {
      setNow(read());
    }, ms);
    return () => {
      clearInterval(timer);
    };
  }, [ms, running, read]);

  return now;
}
