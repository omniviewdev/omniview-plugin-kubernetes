import type { DataState } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useRef, useState } from 'react';

// What a page's `neighbourhood` binding does about reading again. A plugin page's graph binding is a SNAPSHOT: the host never follows it (no watch of any kind), and `refresh()` reads it again. The page offers its explicit refresh and says nothing about
// live following: it reads again when the person presses the page's Refresh, when the object it is rooted at has a new revision under the same identity (a Service whose selector was edited), and on Retry. Nothing here is a timer.

/** The host took the answer back: the person may not read it, or it holds no such object (`replaced`: another has the address). Nothing it gave before is kept. */
export const WITHDRAWN: readonly DataState['phase'][] = ['denied', 'not-found', 'replaced'];
/** The host could not read again what the page may read: it may work next time. */
export const TRANSIENT: readonly DataState['phase'][] = ['failed', 'unavailable'];

/** The codes of a failed run that prove it only a failed read: the cluster or the host could not be reached in time, or was too busy. */
const TRANSIENT_CODES: readonly string[] = ['UNAVAILABLE', 'TIMEOUT', 'RESOURCE_LIMIT', 'CANCELLED'];

/**
 * Whether a failed run may be the person's refusal. The host reports the refusal of a read action as a failed run (`PROVIDER_ERROR`) and not as a denial, so a failure that no code proves transient is treated as one: what the binding gave before is not drawn, and
 * the runtime's data (which it keeps through a failure) is not drawn again until the host delivers again.
 */
export function mayBeRefusal({ phase, error }: DataState): boolean {
  return phase === 'failed' && !TRANSIENT_CODES.includes(error?.code ?? '');
}

type Latch = {
  readonly identity: string;
  /** The delivery the binding's data came from when the withdrawal was seen (`BindingResult.generation`). */
  readonly generation: number;
};

/**
 * What a binding says after the host took its answer back (`denied`, `not-found`, `replaced`). The runtime keeps the data of a graph view through `replaced`, through a reset (`loading`) and through a failure, so a page that drew it would draw rows the host took
 * back. After a withdrawal, the data is fresh exactly when the binding's `generation` is greater than the one seen at the withdrawal (`BindingResult.generation`: it goes up on each delivered answer after a non-ready state, equal to the old or not, and never for a
 * status alone). Until then `answer` is undefined and a `ready` state says `loading`: the page draws nothing of what was withdrawn, and the host's delivery (or the page's Refresh) is what ends it. The latch is of one object: another identity starts clean.
 */
export function useFreshAnswer<T>(identity: string, data: T | undefined, state: DataState, generation: number): { readonly answer: T | undefined; readonly state: DataState; readonly withdrawn: boolean } {
  const [latch, setLatch] = useState<Latch | undefined>(undefined);
  const { phase } = state;
  const withdrawnNow = WITHDRAWN.includes(phase);
  const mine = latch?.identity === identity ? latch : undefined;
  let next: Latch | undefined | 'keep' = 'keep';
  if (withdrawnNow && (mine === undefined || generation > mine.generation)) {
    next = { identity, generation };
  } else if (mine === undefined) {
    next = latch === undefined ? 'keep' : undefined;
  } else if (phase === 'ready' && generation > mine.generation) {
    next = undefined;
  }

  if (next !== 'keep') {
    setLatch(next);
  }

  const released = mine !== undefined && next === undefined;
  const blocked = withdrawnNow || (mine !== undefined && !released);
  const shown: DataState = blocked && phase === 'ready' ? { ...state, phase: 'loading' } : state;
  return { answer: blocked ? undefined : data, state: shown, withdrawn: blocked };
}

// A page's read again asks the host (which declines a read of the same upstream more than once in 5 s). A read that the host rejects is said (`rejected`), whatever the binding's state says.

export type SnapshotRefresh = {
  /** The host's `refresh` of the binding. */
  readonly refresh: () => Promise<void>;
  /** The revision of the object the binding is rooted at, which changes when the object does under one identity. */
  readonly revision: string | undefined;
  /** The page's subscription to its Refresh (`KindSectionsInput.onRefresh`): the listener hands back whether the host took the request, which the page waits for. */
  readonly onRefresh: ((listener: () => void | Promise<void>) => () => void) | undefined;
  /** The answer the binding holds: a rejection is of the read made over this answer, and a new answer is a new word of the host. */
  readonly answer: unknown;
};

const NONE = Symbol('no rejection');

/**
 * `useFreshAnswer` for a read whose failure may be a refusal (`mayBeRefusal`): such a failure latches like a withdrawal, so that nothing the runtime kept is drawn after it until a delivery follows, and the state it tells is the failure itself.
 */
export function useFreshRead<T>(identity: string, data: T | undefined, state: DataState, generation: number): { readonly answer: T | undefined; readonly state: DataState } {
  const refusal = mayBeRefusal(state);
  const { answer, state: latched } = useFreshAnswer(identity, data, refusal ? { ...state, phase: 'denied' } : state, generation);
  return { answer, state: refusal ? state : latched };
}

/** Reads again, and says whether the last read of this answer was rejected. `run` is what Retry calls. */
export function useSnapshotRefresh({ refresh, revision, onRefresh, answer }: SnapshotRefresh): { readonly run: () => void; readonly rejected: boolean } {
  const { run, runForPage, rejected } = useReads(refresh, answer);
  const last = useRef(revision);
  useEffect(() => {
    if (last.current === revision) {
      return;
    }

    last.current = revision;
    run();
  }, [revision, run]);

  useEffect(() => {
    if (onRefresh === undefined) {
      return undefined;
    }

    return onRefresh(runForPage);
  }, [onRefresh, runForPage]);

  return { run, rejected };
}

/**
 * The reads a card makes, each told by its own completion, and only the latest read's completion counts for what the card says: a rejection that comes late, after a newer read, says nothing of the answer the newer read gave. `runForPage` is the same read
 * handing back whether the host took the request, for the page's Refresh to wait for: it rejects when the host could not take it. The host reads asynchronously and an equal answer is no event, so completion of the read is not observable and is never claimed: a read that fails
 * later is the card's own failure row.
 */
function useReads(refresh: () => Promise<void>, answer: unknown): { readonly run: () => void; readonly runForPage: () => Promise<void>; readonly rejected: boolean } {
  const latest = useRef<unknown>(answer);
  useEffect(() => {
    latest.current = answer;
  }, [answer]);
  const [rejectedFor, setRejectedFor] = useState<unknown>(NONE);
  const issued = useRef(0);
  const runForPage = useCallback(async () => {
    issued.current += 1;
    const mine = issued.current;
    try {
      await refresh();
    } catch (error: unknown) {
      if (mine === issued.current) {
        setRejectedFor(latest.current);
      }

      throw error;
    }

    if (mine === issued.current) {
      setRejectedFor(NONE);
    }
  }, [refresh]);
  const run = useCallback(() => {
    runForPage().catch(() => undefined);
  }, [runForPage]);
  return { run, runForPage, rejected: rejectedFor !== NONE && rejectedFor === answer };
}
