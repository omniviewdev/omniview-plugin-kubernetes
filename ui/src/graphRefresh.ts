import type { DataState } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// What a `neighbourhood` binding does about reading again. THE ONE SWITCH is here.
//
// HOST DEFECT: the host at `d9256b2` can report `freshness: 'live'` for a walk while it watches only the ROOT of the walk (for an unrecorded population it names the root and no neighbour), so a Pod or a binding that changes is told to nobody, and the state still
// says `live`. Until the vendored host guarantees the watches of the neighbours of a walk, the plugin treats these walks as SNAPSHOTS whatever the binding says: the cards say so, and the page's Refresh and a new revision of the root always read them again. Remove
// `NEIGHBOUR_WATCHES_GUARANTEED` (and the snapshot note it implies) when a vendored host says in its release notes or its docs/views/MIGRATING.md that a graph binding's watch names the neighbours it reads, and a test of that host shows a neighbour's change reaching a live binding.
export const NEIGHBOUR_WATCHES_GUARANTEED = false;

/** The host took the answer back: the person may not read it, or it holds no such object (`replaced`: another has the address). Nothing it gave before is kept. */
export const WITHDRAWN: readonly DataState['phase'][] = ['denied', 'not-found', 'replaced'];
/** The host could not read again what the page may read: it may work next time. */
export const TRANSIENT: readonly DataState['phase'][] = ['failed', 'unavailable'];

type Latch = {
  readonly identity: string;
  /** The data the binding carried when the withdrawal was seen. */
  readonly stale: unknown;
  /** The host was asked once to read again, after the state came back to `ready` with nothing new. */
  readonly reopened: boolean;
  /** After that read, the state went out of `ready` (the host's reset). */
  readonly passed: boolean;
  /** The host declined that read. */
  readonly declined: boolean;
};

/**
 * What a binding says after the host took its answer back (`denied`, `not-found`, `replaced`). The vendored runtime keeps the data of a graph view through `replaced`, through a reset (`loading`) and through a failure, and clears it only for a denial and a
 * `not-found` status, and its adapter accepts a same-generation `replaced` → `ready` status without replacing the data: so `ready` is no proof of a fresh answer, and an equal answer is the same object, so identity says a new answer only when it differs. (The
 * binding's result exposes no generation or sequence: a `BindingResult.generation` of the host would replace the reopening below.)
 *
 * Once a withdrawal is seen, the data is ignored (`answer` is undefined) until a FRESH DELIVERY: data that is not the data the withdrawal found, or, when the state comes back to `ready` with nothing new, one read of the host's own (`refresh`, once for the
 * withdrawal) after which the state leaves `ready` (its reset) and returns. Meanwhile the state says `loading`; if the host declines the read it says `failed`, and `reopen` asks again. The latch is of one object: another identity starts clean.
 */
export function useFreshAnswer<T>(identity: string, data: T | undefined, state: DataState, refresh: () => Promise<void>): { readonly answer: T | undefined; readonly state: DataState; readonly reopen: () => void; readonly declined: boolean } {
  const [latch, setLatch] = useState<Latch | undefined>(undefined);
  // One more for each time the host is asked to read again; the effect below makes the read for the newest.
  const [ticket, setTicket] = useState(0);
  const { phase } = state;
  const withdrawnNow = WITHDRAWN.includes(phase);
  const mine = latch?.identity === identity ? latch : undefined;
  let next: Latch | undefined | 'keep' = 'keep';
  if (latch !== undefined && mine === undefined) {
    next = withdrawnNow ? { identity, stale: data, reopened: false, passed: false, declined: false } : undefined;
  } else if (withdrawnNow && (mine === undefined || mine.reopened)) {
    next = { identity, stale: data, reopened: false, passed: false, declined: false };
  } else if (mine !== undefined) {
    if (phase === 'ready' && data !== undefined && data !== mine.stale) {
      next = undefined;
    } else if (phase === 'ready' && mine.reopened && mine.passed) {
      next = undefined;
    } else if (phase !== 'ready' && mine.reopened && !mine.passed) {
      next = { ...mine, passed: true };
    } else if (phase === 'ready' && !mine.reopened) {
      // `ready` came back with nothing new: the host is asked once to read again.
      next = { ...mine, reopened: true, passed: false, declined: false };
      setTicket(ticket + 1);
    }
  } else if (withdrawnNow) {
    next = { identity, stale: data, reopened: false, passed: false, declined: false };
  }

  if (next !== 'keep') {
    setLatch(next);
  }

  const released = mine !== undefined && next === undefined;
  const blocked = withdrawnNow || (mine !== undefined && !released);
  const asked = useRef(0);
  useEffect(() => {
    if (ticket === asked.current) {
      return;
    }

    asked.current = ticket;
    refresh().catch(() => {
      setLatch((held) => (held === undefined ? held : { ...held, declined: true }));
    });
  }, [ticket, refresh]);

  const reopen = useCallback(() => {
    setLatch((held) => (held === undefined ? held : { ...held, reopened: false, passed: false, declined: false }));
  }, []);
  const declined = blocked && mine?.declined === true;
  const shown = useMemo<DataState>(() => (blocked && phase === 'ready' ? { ...state, phase: declined ? 'failed' : 'loading' } : state), [blocked, phase, declined, state]);
  return { answer: blocked ? undefined : data, state: shown, reopen, declined };
}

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
  // Each read is told by its own completion, and only the latest read's completion counts: a rejection that comes late, after a newer read, says nothing of the answer the newer read gave.
  const issued = useRef(0);
  const run = useCallback(() => {
    issued.current += 1;
    const mine = issued.current;
    refresh().then(
      () => {
        if (mine === issued.current) {
          setRejectedFor(NONE);
        }
      },
      () => {
        if (mine === issued.current) {
          setRejectedFor(latest.current);
        }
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
