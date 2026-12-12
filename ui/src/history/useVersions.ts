import { coverageUnitsOf, isCancelledError, type GraphHistoryCoverage, type GraphHistoryGap, type GraphHistoryTruncation, type GraphHistoryVersion, type HistoryHostV1, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useRef, useState } from 'react';

import { follow } from './follow';
import { isUnavailable } from './unavailable';

/** How many versions a read asks for: the host's own page is at most 500; a page this size is a screenful of rows and a short answer. */
export const PAGE = 100;

/** The versions of one object, and what is known of the stretches nobody observed. */
export type VersionsRead =
  | { readonly kind: 'loading' }
  /** The host answered that it is not reading the object's kind just now and will: neither a failure nor an empty history. The next change the host tells of reads it again. */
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

/** Whether what the person is reading is not to be replaced by a read of the first page: more pages are loaded, or one is being loaded. */
const keeping = (read: VersionsRead): boolean => read.kind === 'ready' && (read.versions.length > PAGE || read.more === 'loading');

/**
 * The versions of one object, read through the handle. The first page and the stretches nobody observed come together; more pages are asked for by `loadMore`. The tab reads again when the host says that the history changed, and on no other cause: no timer
 * reads it. One read is in flight and any number of changes that come meanwhile are one more, and none is made while the person has loaded more pages (what they are reading is not replaced) or while the host says the tab is not told of changes. Every read
 * ends when the tab goes. A read that fails is `failed`, with `retry`, and is made again by the next change as well; one that is cancelled says nothing; one the host answers `UNAVAILABLE` is `starting`, with nobody to press anything, and is made again by
 * the next change. A list that is drawn stays drawn while the host is not reading its kind.
 */
export function useVersions(history: HistoryHostV1, reference: ResourceReference): { readonly read: VersionsRead; readonly retry: () => void; readonly loadMore: () => void } {
  const key = JSON.stringify(reference.address);
  const [held, setHeld] = useState<{ readonly key: string; readonly read: VersionsRead }>({ key, read: LOADING });
  const [attempt, setAttempt] = useState(0);
  const read = held.key === key ? held.read : LOADING;
  const shown = useRef<VersionsRead>(LOADING);
  const more = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    shown.current = read;
  });

  useEffect(
    () =>
      follow(
        history,
        async (signal) => {
          const gaps = history.coverage({ units: coverageUnitsOf([reference.address]).units }, { signal }).then(
            (answer): Gaps => ({ gaps: answer.populations.flatMap((population) => population.gaps), gapsRead: answer.truncation.truncated ? 'cut' : 'ready' }),
            (error: unknown): Gaps => {
              if (isCancelledError(error) || isUnavailable(error)) {
                throw error;
              }

              return { gaps: [], gapsRead: 'failed' };
            },
          );
          return Promise.all([history.versions({ reference, limit: PAGE }, { signal }), gaps]).then(
            ([answer, found]) => {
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

              setHeld((current) => (current.key === key && current.read.kind === 'ready' ? current : { key, read: STARTING }));
            },
          );
        },
        { again: () => !keeping(shown.current) },
      ),
    [history, reference, key, attempt],
  );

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
