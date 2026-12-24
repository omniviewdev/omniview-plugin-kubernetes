import { useEffect, useRef, useState } from 'react';

import type { DataActions } from './save';

// Whether the cluster lets the person update the object, asked once for each object the page shows (`kubernetes.data-access.v1`, a SelfSubjectAccessReview). The answer is advice for the page: a person who is told no sees
// the keys read-only with the reason; one who is told yes can still be refused at the save, and the save says so. An answer that does not come (the cluster could not be asked) leaves editing available, since the cluster is the
// judge of the write and not this check.

export type Access = 'checking' | 'allowed' | 'denied' | 'unknown';

/** With no `actions` there is no object to ask about yet. */
export function useAccess(actions: Pick<DataActions, 'access'> | undefined, identity: string): Access {
  const [answer, setAnswer] = useState<{ readonly identity: string; readonly access: Access }>();
  // The call is made again for another object, and not for another copy of the same one: what asks is the latest, and what decides to ask is the identity.
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  useEffect(() => {
    const controller = new AbortController();
    void latest.current?.access(controller.signal).then(
      (allowed) => {
        if (!controller.signal.aborted) {
          setAnswer({ identity, access: allowed ? 'allowed' : 'denied' });
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setAnswer({ identity, access: 'unknown' });
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [identity]);
  return answer?.identity === identity ? answer.access : 'checking';
}
