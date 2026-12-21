import { jsonToValue, useBinding, valueToJSON, type DataState, type HostRecord, type ReadBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo } from 'react';

import { decodeInspection } from './decode';
import { INSPECT_ACTION } from './model';
import type { Inspection } from './model';

/** Why the backend did not say what an object holds, in the classes a person can act on: the cluster refused the read, the object is not the one that was shown, or the read failed. */
export type InspectionFailure = 'refused' | 'changed' | 'failed';

/** What a read of the backend is: not asked (nothing to ask), on its way, failed, or answered. */
export type InspectionRead =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly why: InspectionFailure }
  | { readonly kind: 'ready'; readonly value: Inspection };

const IDLE = { kind: 'idle' } as const satisfies InspectionRead;
const LOADING = { kind: 'loading' } as const satisfies InspectionRead;

/** The action takes no input, and its schema says an object: the input is the empty one. The host sends the null value for a read that names none, which that schema refuses. */
const NO_INPUT = jsonToValue({});

const FAILED_WHY: Readonly<Record<string, InspectionFailure>> = {
  FORBIDDEN: 'refused',
  UNAUTHORIZED: 'refused',
  CONFLICT: 'changed',
};

/**
 * What the host's state of the read, and the answer it holds, say of the object's keys. Only an answer that the state calls ready is drawn: the host keeps the last answer through a failed run, but a certificate that the cluster no longer
 * confirms is not drawn as the one that is there, so a failed run is a failure (told by the code the host gives it) and the page offers Retry. A denial is the cluster's refusal, and an object that is gone or that another has replaced (a
 * Secret made again under its name) is not the one that was shown (`changed`). An answer that does not decode is a failure, and nothing of it reaches a component.
 */
function readOf(answer: Inspection | undefined, { phase, error }: DataState): InspectionRead {
  switch (phase) {
    case 'idle':
      return IDLE;
    case 'loading':
      return LOADING;
    case 'ready':
      return answer === undefined ? { kind: 'failed', why: 'failed' } : { kind: 'ready', value: answer };
    case 'denied':
      return { kind: 'failed', why: 'refused' };
    case 'not-found':
    case 'replaced':
      return { kind: 'failed', why: 'changed' };
    case 'failed':
    case 'unavailable':
      return { kind: 'failed', why: FAILED_WHY[error?.code ?? ''] ?? 'failed' };
  }
}

/**
 * Asks the backend what the keys of the object a record holds contain (`kubernetes.data-inspect.v1`): the certificates and their chain, the registries of a pull Secret, the claims of a token. The action reads the object from the cluster
 * with the person's own permission to get it, and it is declared for the object the page was shown, so the call names its incarnation, and an object that was made again under its name is another object.
 *
 * It is a `read` binding, and the action declares that it follows its own object (`Follows.Self`): the host runs it again when the object has a new revision and tells the new answer. Nothing here asks again but `retry`, which asks the host to
 * (at most once in 5 s). `enabled` says whether the object has anything to ask; nothing is asked before the page holds the record, none is asked for a record that names no incarnation, and the binding closes with the component that asked, which
 * is why the viewer asks only while a person has it open.
 */
export function useInspectionRead({ pluginID, record, enabled }: { readonly pluginID: string; readonly record: HostRecord | undefined; readonly enabled: boolean }): { readonly read: InspectionRead; readonly retry: () => void } {
  const route = record?.route;
  const reference = record?.record.reference;
  const asking = enabled && route !== undefined && reference !== undefined && reference.incarnation !== undefined && reference.incarnation !== '';
  const binding = useMemo<ReadBinding | undefined>(
    () => (asking && route !== undefined && reference !== undefined ? { source: 'read', plugin: pluginID, action: INSPECT_ACTION, target: { route, reference }, params: NO_INPUT } : undefined),
    [asking, pluginID, route, reference],
  );
  const { data, state, refresh } = useBinding(binding);
  const answer = useMemo(() => (data === undefined ? undefined : decodeInspection(valueToJSON(data))), [data]);
  // Whether the read names anything, not which object names it: a new revision of the object's record is a new binding of the same value, and is no new answer.
  const named = binding !== undefined;
  const read = useMemo<InspectionRead>(() => (named ? readOf(answer, state) : IDLE), [named, answer, state]);
  const retry = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return { read, retry };
}
