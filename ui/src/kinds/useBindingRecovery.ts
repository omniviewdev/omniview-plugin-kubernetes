import { useEffect, useRef } from 'react';

import { settled } from './useKindRows';

/** A re-resolution alone does not prove recovery: wait for a matching readable publication. */
export function useBindingRecovery(resolution: string | object, changed: boolean, recovered: boolean, resolveAgain: () => Promise<unknown>) {
  const attempted = useRef<string | object | undefined>(undefined);
  useEffect(() => {
    if (recovered || attempted.current !== resolution) attempted.current = undefined;
    if (!changed || attempted.current === resolution) return;
    attempted.current = resolution;
    void settled(resolveAgain);
  }, [resolution, changed, recovered, resolveAgain]);
}
