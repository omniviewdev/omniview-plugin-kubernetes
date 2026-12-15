import { callAction, isCancelledError, jsonToValue, parseAppError, valueToJSON, type HistoryHostV1, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useState } from 'react';

import { follow, followsChanges } from '../../history/follow';

import { decodeNamespaceSummary, NAMESPACE_SUMMARY_ACTION, type NamespaceSummary } from './summary';

/** What the read of what a Namespace holds is: on its way, refused to the person, failed, or answered. */
export type SummaryRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly summary: NamespaceSummary };

const LOADING = { kind: 'loading' } as const satisfies SummaryRead;
const DENIED = { kind: 'denied' } as const satisfies SummaryRead;
const FAILED = { kind: 'failed' } as const satisfies SummaryRead;

/**
 * The least time between the start of one read and the start of the next. A change anywhere in the connection asks for a new read (below), and a busy cluster changes many times a second; the summary is several reads of the API server,
 * so the changes that come while a read is in flight and in the time after it are one more read, made when that time is over. Nothing is read for the time itself: with no change there is no read.
 */
export const SUMMARY_GAP_MS = 2000;

type Held = { readonly key: string; readonly read: SummaryRead; readonly text?: string };

/** A promise that waits, and stops waiting at once when the signal ends. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
    return promise;
  }

  const done = (): void => {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done);
  return promise;
}

/**
 * Reads what a Namespace holds from the plugin's backend (`kubernetes.namespace-summary.v1`) and keeps it current. The read is made when the page shows the Namespace, again when the Namespace's own record changes (its `sourceRevision`), and
 * again when the host says that the history of the connection changed, which is how a Pod that fails, a Deployment that is scaled or a quota that fills is seen: through `follow`, so that one read is in flight and any number of changes that come
 * meanwhile are one more. No timer reads it. A window with no history reads when the record changes and when the person asks (`retry`, or the page's Refresh); the page then does not follow the other objects, and says what it has as of its last read.
 * An answer that says what the last said keeps the last, so that nothing that is drawn is drawn again for it. `record` is the page's own record of the Namespace: nothing is read until the page has it.
 */
export function useNamespaceSummary(plugin: string, handle: HistoryHostV1 | undefined, record: HostRecord | undefined): { readonly read: SummaryRead; readonly retry: () => void } {
  const history = followsChanges(handle) ? handle : undefined;
  const reference = record?.record.reference;
  const route = record?.route;
  const revision = record?.record.sourceRevision ?? '';
  const key = reference === undefined || route === undefined ? '' : JSON.stringify([route.connection, reference.address, reference.incarnation]);
  const [held, setHeld] = useState<Held>({ key, read: LOADING });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (reference === undefined || route === undefined) {
      return undefined;
    }

    const ask = async (signal: AbortSignal): Promise<void> => {
      try {
        const answer = valueToJSON(await callAction({ pluginID: plugin, signal, request: { route, reference, action: NAMESPACE_SUMMARY_ACTION, input: jsonToValue({}) } }));
        if (signal.aborted) {
          return;
        }

        const text = JSON.stringify(answer);
        const summary = decodeNamespaceSummary(answer);
        setHeld((current) => (current.key === key && current.text === text ? current : { key, read: { kind: 'ready', summary }, text }));
      } catch (error: unknown) {
        if (signal.aborted || isCancelledError(error)) {
          return;
        }

        setHeld({ key, read: parseAppError(error).code === 'FORBIDDEN' ? DENIED : FAILED });
      }

      await wait(SUMMARY_GAP_MS, signal);
    };
    if (history !== undefined) {
      return follow(history, ask);
    }

    const only = new AbortController();
    void ask(only.signal);
    return () => {
      only.abort();
    };
  }, [plugin, history, route, reference, key, revision, attempt]);

  const retry = useCallback(() => {
    setHeld({ key, read: LOADING });
    setAttempt((count) => count + 1);
  }, [key]);

  return { read: held.key === key ? held.read : LOADING, retry };
}
