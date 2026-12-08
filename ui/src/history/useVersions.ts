import { coverageUnitsOf, isCancelledError, type GraphHistoryCoverage, type GraphHistoryGap, type GraphHistoryTruncation, type GraphHistoryVersion, type HistoryHostV1, type ResourceReference } from '@omniviewdev/runtime/ui/v1';
import { useCallback, useEffect, useRef, useState } from 'react';

import { isUnavailable, retryDelay } from './unavailable';
import { useClock } from './useClock';

/** How many versions a read asks for: the host's own page is at most 500; a page this size is a screenful of rows and a short answer. */
export const PAGE = 100;

/** How often a tab that shows the object's own history asks again. */
const REFRESH_MS = 30_000;

/** The versions of one object, and what is known of the stretches nobody observed. */
export type VersionsRead =
  | { readonly kind: 'loading' }
  /** The host answered that it is not reading the object's kind just now and will: neither a failure nor an empty history. It is asked again until it answers. */
  | { readonly kind: 'starting' }
  | { readonly kind: 'failed' }
  | {
      readonly kind: 'ready';
      /** Newest first, every page that was loaded. */
      readonly versions: readonly GraphHistoryVersion[];
      /** The cursor of the next page: empty on the last. */
      readonly next: string;
      readonly coverage: GraphHistoryCoverage;
      readonly truncation: GraphHistoryTruncation;
      /** The stretches nobody observed in the object's population. */
      readonly gaps: readonly GraphHistoryGap[];
      /** `failed` and `cut`: the stretches could not be read, or not in full, so only the ones next to a version are known. */
      readonly gapsRead: 'ready' | 'failed' | 'cut';
      /** The next page: not asked for, being read, or it could not be read. */
      readonly more: 'idle' | 'loading' | 'failed';
    };

const LOADING = { kind: 'loading' } as const satisfies VersionsRead;
const STARTING = { kind: 'starting' } as const satisfies VersionsRead;

type Ready = Extract<VersionsRead, { readonly kind: 'ready' }>;

type Gaps = { readonly gaps: readonly GraphHistoryGap[]; readonly gapsRead: Ready['gapsRead'] };

/**
 * The versions of one object, read through the handle. The first page and the stretches nobody observed come together; more pages are asked for by `loadMore`. The tab asks again every thirty seconds, unless the person has loaded more
 * pages (what they are reading is not replaced), and ends every read when it goes. A read that fails is `failed`, with `retry`; one that is cancelled says nothing; one the host answers `UNAVAILABLE` is `starting`, and is asked again
 * after a wait that grows to fifteen seconds, with no one to press anything. A list that is drawn stays drawn while the host is not reading its kind.
 */
export function useVersions(history: HistoryHostV1, reference: ResourceReference): { readonly read: VersionsRead; readonly retry: () => void; readonly loadMore: () => void } {
  const key = JSON.stringify(reference.address);
  const [held, setHeld] = useState<{ readonly key: string; readonly read: VersionsRead }>({ key, read: LOADING });
  const [attempt, setAttempt] = useState(0);
  const read = held.key === key ? held.read : LOADING;
  const frozen = read.kind === 'ready' && read.versions.length > PAGE;
  const now = useClock(REFRESH_MS, !frozen);
  const more = useRef<AbortController | undefined>(undefined);
  const unavailable = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaps = history.coverage({ units: coverageUnitsOf([reference.address]).units }, { signal }).then(
      (answer): Gaps => ({ gaps: answer.populations.flatMap((population) => population.gaps), gapsRead: answer.truncation.truncated ? 'cut' : 'ready' }),
      (error: unknown): Gaps => {
        if (isCancelledError(error) || isUnavailable(error)) {
          throw error;
        }

        return { gaps: [], gapsRead: 'failed' };
      },
    );
    Promise.all([history.versions({ reference, limit: PAGE }, { signal }), gaps]).then(
      ([answer, found]) => {
        unavailable.current = 0;
        setHeld({ key, read: { kind: 'ready', versions: answer.versions, next: answer.next, coverage: answer.coverage, truncation: answer.truncation, ...found, more: 'idle' } });
      },
      (error: unknown) => {
        if (isCancelledError(error)) {
          return;
        }

        if (!isUnavailable(error)) {
          setHeld({ key, read: { kind: 'failed' } });
          return;
        }

        unavailable.current += 1;
        setHeld((current) => (current.key === key && current.read.kind === 'ready' ? current : { key, read: STARTING }));
        timer = setTimeout(() => {
          setAttempt((count) => count + 1);
        }, retryDelay(unavailable.current));
      },
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [history, reference, key, attempt, now]);

  useEffect(
    () => () => {
      more.current?.abort();
    },
    [],
  );

  const retry = useCallback(() => {
    setHeld({ key, read: LOADING });
    setAttempt((count) => count + 1);
  }, [key]);

  const loadMore = useCallback(() => {
    if (read.kind !== 'ready' || read.next === '' || read.more === 'loading') {
      return;
    }

    more.current?.abort();
    const controller = new AbortController();
    more.current = controller;
    const settle = (change: (current: Ready) => Ready): void => {
      setHeld((current) => (current.key === key && current.read.kind === 'ready' ? { key, read: change(current.read) } : current));
    };
    settle((current) => ({ ...current, more: 'loading' }));
    history.versions({ reference, limit: PAGE, cursor: read.next }, { signal: controller.signal }).then(
      (answer) => {
        settle((current) => ({ ...current, versions: [...current.versions, ...answer.versions], next: answer.next, coverage: answer.coverage, truncation: answer.truncation, more: 'idle' }));
      },
      (error: unknown) => {
        if (!isCancelledError(error)) {
          settle((current) => ({ ...current, more: 'failed' }));
        }
      },
    );
  }, [read, history, reference, key]);

  return { read, retry, loadMore };
}
