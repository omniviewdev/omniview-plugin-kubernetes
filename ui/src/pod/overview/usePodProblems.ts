import { useEffect, useMemo, useState } from 'react';

import type { PodDetail } from '../data/object';

import { problemsNow, type PodProblems } from './problems';

/** The problems of the Pod on screen. Some are problems only once they have lasted, so it is looked at again when the next of them is due: one timer, and none where nothing is due. */
export function usePodProblems(pod: PodDetail | undefined): PodProblems | undefined {
  // The last moment that was waited for.
  const [waited, setWaited] = useState(0);
  const found = useMemo(() => (pod === undefined ? undefined : problemsNow(pod, waited)), [pod, waited]);
  const due = found?.due;
  useEffect(() => {
    if (due === undefined) {
      return undefined;
    }

    const timer = setTimeout(() => {
      setWaited(due);
    }, due - Date.now());
    return () => {
      clearTimeout(timer);
    };
  }, [due]);
  return found;
}
