import { isCancelledError, parseAppError, sameNeighbourhood, type GraphCoverage, type GraphNeighbourhood, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useState } from 'react';

import { useFollowedRead, useMoves, type PageGraph } from '../history/pageGraph';
import { isUnavailable } from '../history/unavailable';

import { MAX_NODES, OWNS, UP, USES, usedByOf, type UsedBy } from './usedBy';

/** What the read of what uses an object is: on its way, answered "not just now" by the host (it is about to read the kind), failed, or answered. */
export type UsedByRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'failed' }
  /** `absent`: the history holds nothing of the object, so there is no answer that says what it did not observe. */
  | { readonly kind: 'ready'; readonly used: UsedBy; readonly coverage: GraphCoverage; readonly absent?: true };

const LOADING = { kind: 'loading' } as const satisfies UsedByRead;
const STARTING = { kind: 'starting' } as const satisfies UsedByRead;
const FAILED = { kind: 'failed' } as const satisfies UsedByRead;
const ABSENT = {
  kind: 'ready',
  used: { users: [], unobserved: false, cut: false },
  coverage: { partial: false, unobserved: [], unobservedTotal: 0, historyStart: '', beforeHistoryStart: false, skipped: [] },
  absent: true,
} as const satisfies UsedByRead;

/** What uses an object, as the card of a ConfigMap, a Secret, an account or a claim reads it: a Pod or a workload that reads it, and what makes a Pod. */
const USERS: readonly string[] = [USES, OWNS];

type Held = { readonly key: string; readonly read: UsedByRead; readonly neighbourhood?: GraphNeighbourhood };

/**
 * Reads what uses an object from the host's history of the connection, and follows it: the read is made once when the object is shown and again when the host says that the history changed, and on no other cause. No timer reads it, one read is
 * in flight and any number of changes that come meanwhile are one more, and none is made while the host says the page is not told of changes (`follow`). The host answers `UNAVAILABLE` for a kind it is not reading just now: that is `starting`, and
 * the next change reads it again; what is already drawn stays drawn meanwhile. A read that fails is `failed`, made again by the next change or by `retry`, and a read that says what the last said keeps the last, so that nothing that is drawn is made
 * again for it. `mayBeAbsent` takes `NOT_FOUND` for an object with no user. `relationships` and `up` say what is read around the object (a caller that reads less passes a constant array: a new one each render would read again each render). With `enabled` false (no history, a kind it does not follow) nothing is read and the read is `loading`, which the page does not draw. `reference` is the one `useNamed` holds for as long as it names the same object.
 */
export function useUsedBy({ graph, reference, enabled, relationships = USERS, up = UP, mayBeAbsent = false }: { readonly graph: PageGraph | undefined; readonly reference: ResourceReference | undefined; readonly enabled: boolean; readonly relationships?: readonly string[]; readonly up?: number; readonly mayBeAbsent?: boolean }): { readonly read: UsedByRead; readonly retry: () => void } {
  const key = reference === undefined ? '' : JSON.stringify([reference.address, reference.incarnation]);
  const [held, setHeld] = useState<Held>({ key, read: LOADING });
  const [attempt, setAttempt] = useState(0);

  const ask = useCallback(
    async (signal: AbortSignal) => {
      if (graph === undefined || reference === undefined) {
        return;
      }

      await graph.host.neighbourhood({ target: { pluginID: graph.pluginID, route: graph.route, reference }, up, down: 0, relationships, maxNodes: MAX_NODES }, { signal }).then(
        (neighbourhood) => {
          if (signal.aborted) {
            return;
          }

          setHeld((current) =>
            current.key === key && current.neighbourhood !== undefined && sameNeighbourhood(current.neighbourhood, neighbourhood)
              ? current
              : { key, read: { kind: 'ready', used: usedByOf(neighbourhood), coverage: neighbourhood.coverage }, neighbourhood },
          );
        },
        (error: unknown) => {
          if (signal.aborted || isCancelledError(error)) {
            return;
          }

          setHeld((current) => {
            // An object that is only named (the Secret of a certificate that is not issued yet) may be one the history holds nothing of: that is an answer, not a failure.
            if (mayBeAbsent && parseAppError(error).code === 'NOT_FOUND') {
              return current.key === key && current.read === ABSENT ? current : { key, read: ABSENT };
            }

            if (!isUnavailable(error)) {
              return { key, read: FAILED };
            }

            return current.key === key && current.read.kind === 'ready' ? current : { key, read: STARTING };
          });
        },
      );
    },
    [graph, reference, key, relationships, up, mayBeAbsent],
  );
  const asked = enabled && graph !== undefined && reference !== undefined;
  const moves = useMoves(asked ? graph : undefined, asked ? reference : undefined, up, 0);
  useFollowedRead(asked ? ask : undefined, moves.data + moves.recording, moves.live, undefined, attempt);

  const retry = useCallback(() => {
    setHeld({ key, read: LOADING });
    setAttempt((count) => count + 1);
  }, [key]);

  return { read: held.key === key ? held.read : LOADING, retry };
}
