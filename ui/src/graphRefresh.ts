import type { DataState } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useRef, useState } from 'react';

// What a `neighbourhood` binding does about reading again. THE ONE SWITCH is here.
//
// HOST DEFECT: the host at `d9256b2` can report `freshness: 'live'` for a walk while it watches only the ROOT of the walk (for an unrecorded population it names the root and no neighbour), so a Pod or a binding that changes is told to nobody, and the state still
// says `live`. Until the vendored host guarantees the watches of the neighbours of a walk, the plugin treats these walks as SNAPSHOTS whatever the binding says: the cards say so, and the page's Refresh and a new revision of the root always read them again. Remove
// `NEIGHBOUR_WATCHES_GUARANTEED` (and the snapshot note it implies) when a vendored host says in its release notes or its docs/views/MIGRATING.md that a graph binding's watch names the neighbours it reads, and a test of that host shows a neighbour's change reaching a live binding.
export const NEIGHBOUR_WATCHES_GUARANTEED = false;

/** Whether the host keeps the answer of a neighbourhood walk current. Only the host's word AND the guarantee above say yes. */
export function followsWalk({ freshness }: Pick<DataState, 'freshness'>): boolean {
  return NEIGHBOUR_WATCHES_GUARANTEED && freshness === 'live';
}

// A snapshot is read again, asking the host (which declines a read of the same upstream more than once in 5 s), when the person presses the page's Refresh and when the object it is rooted at has a new revision under the same identity (a Service whose selector was
// edited). A read that the host rejects is said (`rejected`), whatever the binding's state says. Nothing here is a timer.

export type SnapshotRefresh = {
  /** The host's `refresh` of the binding. */
  readonly refresh: () => Promise<void>;
  /** The host keeps the answer current (`followsWalk`): nothing here reads on its own account. */
  readonly followed: boolean;
  /** The revision of the object the binding is rooted at, which changes when the object does under one identity. */
  readonly revision: string | undefined;
  /** The page's subscription to its Refresh (`KindSectionsInput.onRefresh`). */
  readonly onRefresh: ((listener: () => void) => () => void) | undefined;
  /** The answer the binding holds: a rejection is of the read made over this answer, and a new answer is a new word of the host. */
  readonly answer: unknown;
};

const NONE = Symbol('no rejection');

/** Reads again, and says whether the last read of this answer was rejected. `run` is what Retry calls. */
export function useSnapshotRefresh({ refresh, followed, revision, onRefresh, answer }: SnapshotRefresh): { readonly run: () => void; readonly rejected: boolean } {
  const latest = useRef<unknown>(answer);
  useEffect(() => {
    latest.current = answer;
  }, [answer]);
  const [rejectedFor, setRejectedFor] = useState<unknown>(NONE);
  const run = useCallback(() => {
    refresh().then(
      () => {
        setRejectedFor(NONE);
      },
      () => {
        setRejectedFor(latest.current);
      },
    );
  }, [refresh]);

  const last = useRef(revision);
  useEffect(() => {
    if (last.current === revision) {
      return;
    }

    last.current = revision;
    if (!followed) {
      run();
    }
  }, [revision, followed, run]);

  useEffect(() => {
    if (followed || onRefresh === undefined) {
      return undefined;
    }

    return onRefresh(run);
  }, [followed, onRefresh, run]);

  return { run, rejected: rejectedFor !== NONE && rejectedFor === answer };
}
