import { useEffect, useMemo, useState } from 'react';

import type { PodDetail } from '../data/object';

import { problemsNow, type PodProblems } from './problems';

/** One timer to the next moment at which a rule that waits on the time comes due, and none where nothing is due. */
export function useDue(due: number | undefined, reached: (moment: number) => void): void {
  useEffect(() => {
    if (due === undefined) {
      return undefined;
    }

    const timer = setTimeout(() => {
      reached(due);
    }, due - Date.now());
    return () => {
      clearTimeout(timer);
    };
  }, [due, reached]);
}

/** The problems of the Pod on screen. Some are problems only once they have lasted, so it is looked at again when the next of them is due: one timer, and none where nothing is due. */
export function usePodProblems(pod: PodDetail | undefined): PodProblems | undefined {
  // The last moment that was waited for.
  const [waited, setWaited] = useState(0);
  const found = useMemo(() => (pod === undefined ? undefined : problemsNow(pod, waited)), [pod, waited]);
  useDue(found?.due, setWaited);
  return found;
}
