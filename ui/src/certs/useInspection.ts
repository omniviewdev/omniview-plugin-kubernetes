import { callAction, isCancelledError, jsonToValue, parseAppError, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useState } from 'react';

import { decodeInspection } from './decode';
import { INSPECT_ACTION, type Inspection } from './model';

/** Why the backend did not say what an object holds, in the classes a person can act on: the cluster refused the read, the object is not the one that was shown, or the read failed. */
export type InspectionFailure = 'refused' | 'changed' | 'failed';

/** What a read of the backend is: not asked (nothing to ask), on its way, failed, or answered. */
export type InspectionRead =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly why: InspectionFailure }
  | { readonly kind: 'ready'; readonly value: Inspection };

const IDLE = { kind: 'idle' } as const;
const LOADING = { kind: 'loading' } as const;

type Held = { readonly object: string; readonly read: InspectionRead };

function failureOf(error: unknown): InspectionFailure {
  const { code, status } = parseAppError(error);
  if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || status === 403 || status === 401) {
    return 'refused';
  }

  return code === 'CONFLICT' ? 'changed' : 'failed';
}

/**
 * Asks the backend what the keys of the object a record holds contain (`kubernetes.data-inspect.v1`): the certificates and their chain, the registries of a pull Secret, the claims of a token. The action takes no input; it reads the object from the
 * cluster, and it is declared for the object the page was shown, so the call names its incarnation, and an object that was made again under its name is answered CONFLICT.
 *
 * The SDK has no action a page can subscribe to, so the page asks again for the causes that say the object changed, and no other: its record changing (the source view renews a record object only when the object changed, and the cluster's version of it,
 * `sourceRevision`, moves with it) and its incarnation. No timer asks. What was drawn stays drawn while the next answer is on its way and when it fails, unless the object is another one; an answer that says what the last said is the last, so that nothing drawn is drawn again for it. `enabled` says
 * whether the object has anything to ask; nothing is asked before the page holds the record, and none is asked for a record that names no incarnation. `retry` asks again for the one that failed.
 */
export function useInspection({ pluginID, record, enabled }: { readonly pluginID: string; readonly record: HostRecord | undefined; readonly enabled: boolean }): { readonly read: InspectionRead; readonly retry: () => void } {
  const incarnation = record?.record.reference.incarnation;
  const asking = enabled && record !== undefined && incarnation !== undefined && incarnation !== '';
  // The object the answer is of: a record of the same object in another revision keeps what is drawn, another object does not.
  const object = record === undefined ? '' : JSON.stringify([pluginID, record.route.connection, record.addressKey, incarnation]);
  const [held, setHeld] = useState<Held>({ object, read: LOADING });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!asking || record === undefined) {
      return undefined;
    }

    const once = new AbortController();
    const { signal } = once;
    void (async () => {
      try {
        const answer = await callAction({ pluginID, signal, request: { route: record.route, reference: record.record.reference, action: INSPECT_ACTION, input: jsonToValue({}) } });
        if (signal.aborted) {
          return;
        }

        const value = decodeInspection(valueToJSON(answer));
        setHeld((current) => {
          if (value === undefined) {
            return { object, read: { kind: 'failed', why: 'failed' } };
          }

          return current.object === object && current.read.kind === 'ready' && JSON.stringify(current.read.value) === JSON.stringify(value) ? current : { object, read: { kind: 'ready', value } };
        });
      } catch (error: unknown) {
        if (signal.aborted || isCancelledError(error)) {
          return;
        }

        setHeld((current) => (current.object === object && current.read.kind === 'ready' ? current : { object, read: { kind: 'failed', why: failureOf(error) } }));
      }
    })();
    return () => {
      once.abort();
    };
  }, [asking, pluginID, record, object, attempt]);

  const retry = useCallback(() => {
    setHeld({ object, read: LOADING });
    setAttempt((count) => count + 1);
  }, [object]);

  if (!asking) {
    return { read: IDLE, retry };
  }

  return { read: held.object === object ? held.read : LOADING, retry };
}
