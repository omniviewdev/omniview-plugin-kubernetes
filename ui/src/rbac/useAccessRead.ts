import { useBinding, valueToJSON, type DataState, type HostRecord, type ReadBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { mayBeRefusal, TRANSIENT, useFreshRead, useSnapshotRefresh, WITHDRAWN } from '../graphRefresh';

import { accessInput, decodeAccess, type Access, type BackendRead, type ReadFailure } from './accessRead';
import { WORKLOAD_RBAC_ACTION } from './workloadRead';

const LOADING = { kind: 'loading' } as const satisfies BackendRead<Access>;

/** The host's own code for a failed run, in the words of a card. A code it has no word for is a failed read. */
const FAILED_AS: Readonly<Record<string, ReadFailure>> = {
  FORBIDDEN: 'denied',
  UNAUTHORIZED: 'sign-in',
  CONFLICT: 'changed',
  NOT_FOUND: 'removed',
};

/**
 * What the host's state of the read says of the answer it holds. `null` is an answer that is not what the contract says, which is a failed read and never a guess. A denial is the person's refusal; an object that is gone or that another has taken the
 * place of is not the one the card was drawn for.
 */
function readOf(answer: Access | null | undefined, { phase, error }: DataState): BackendRead<Access> {
  switch (phase) {
    case 'idle':
    case 'loading':
      return LOADING;
    case 'ready':
      return answer === undefined || answer === null ? { kind: 'failed', failure: 'failed' } : { kind: 'ready', value: answer };
    case 'denied':
      return { kind: 'failed', failure: 'denied' };
    case 'not-found':
      return { kind: 'failed', failure: 'removed' };
    case 'replaced':
      return { kind: 'failed', failure: 'changed' };
    case 'failed':
    case 'unavailable':
      return { kind: 'failed', failure: FAILED_AS[error?.code ?? ''] ?? 'failed' };
  }
}

type Held = { readonly identity: string; readonly value: Access };

/**
 * The bindings that name the ServiceAccount of `record`, read by the plugin's backend and kept current by the host. The review declares that it follows the Roles, ClusterRoles, RoleBindings and ClusterRoleBindings (`MinInterval` one second), so the host
 * runs it again when one of them changes and tells the new answer: nothing here asks again but `retry` and the page's Refresh (`onRefresh`), which ask the host to (at most once in 5 s), and no timer does. `record` is the object the page may read at its
 * current version: nothing is read without it. `shown` is the object the page draws, whose answer stays drawn while the host reads again and is no answer for another object.
 *
 * `live` says the host keeps the answer current. When it does not (what the review follows is not being watched), the answer is what the cluster said when the host last read it, and the card says so.
 */
export function useAccessRead(
  plugin: string,
  shown: HostRecord | undefined,
  record: HostRecord | undefined,
  onRefresh?: (listener: () => void | Promise<void>) => () => void,
): { readonly read: BackendRead<Access>; readonly retry: () => void; readonly readAt: number | undefined } {
  const route = record?.route;
  const reference = record?.record.reference;
  const version = record?.record.sourceRevision;
  const asking = route !== undefined && reference?.incarnation !== undefined && reference.incarnation !== '' && version !== undefined && version !== '';
  const binding = useMemo<ReadBinding | undefined>(
    () => (asking ? { source: 'read', plugin, action: WORKLOAD_RBAC_ACTION, target: { route, reference }, params: accessInput(version) } : undefined),
    [asking, plugin, route, reference, version],
  );
  const { data, state: bound, generation, refresh } = useBinding(binding);
  const identity = shown === undefined ? '' : JSON.stringify([shown.addressKey, shown.record.reference.incarnation]);
  // What the binding still carries after the host took its answer back is no answer until a fresh delivery.
  const { answer, state } = useFreshRead(JSON.stringify([record?.addressKey, reference?.incarnation, version]), data, bound, generation);
  const decoded = useMemo<Access | null | undefined>(() => {
    if (answer === undefined) {
      return undefined;
    }

    try {
      return decodeAccess(valueToJSON(answer));
    } catch {
      return null;
    }
  }, [answer]);
  // The version of the object is part of what is asked, so a new version is a new binding, not a revision to read again for.
  const { run, rejected } = useSnapshotRefresh({ refresh, revision: undefined, onRefresh, answer: data });
  const fresh = useMemo(() => readOf(decoded, state), [decoded, state]);
  const [held, setHeld] = useState<Held | undefined>(undefined);
  if (binding !== undefined && fresh.kind === 'ready' && state.phase === 'ready' && (held?.identity !== identity || held.value !== fresh.value)) {
    setHeld({ identity, value: fresh.value });
  } else if (held !== undefined && (binding === undefined || held.identity !== identity || WITHDRAWN.includes(state.phase) || mayBeRefusal(state))) {
    // The binding went away, is another object's, the host withdrew the answer, or a run failed in a way that may be the person's refusal (the host reports a refused action as a failed run): the card draws nothing of what it held, and no later failure brings it back.
    setHeld(undefined);
  }

  const read = useMemo<BackendRead<Access>>(() => {
    const kept = held?.identity === identity ? held.value : undefined;
    // The host reads again: the answer it holds stays drawn.
    if (fresh.kind === 'loading' && kept !== undefined) {
      return { kind: 'ready', value: kept };
    }

    // Only a failure of the read, not a refusal, keeps the last answer beside it.
    if (fresh.kind === 'failed' && TRANSIENT.includes(state.phase) && !mayBeRefusal(state) && kept !== undefined) {
      return { ...fresh, value: kept };
    }

    // A read the host rejected over the answer the card draws: the answer stays, with the failure beside it.
    if (rejected && fresh.kind === 'ready') {
      return { kind: 'failed', failure: 'failed', value: fresh.value };
    }

    return fresh;
  }, [fresh, held, identity, state.phase, rejected]);
  // Current only when the host says the run is followed and the review says it follows every kind it reads: a kind that is read and not followed would look current for ever.
  const value = read.kind === 'loading' ? undefined : read.value;
  const live = state.phase === 'ready' && state.freshness === 'live' && value?.followsAll === true;
  // When what the card draws was read, where nothing keeps it current.
  const confirmed = live || state.asOf === undefined ? Number.NaN : Date.parse(state.asOf);
  return { read, retry: run, readAt: value === undefined || Number.isNaN(confirmed) ? undefined : confirmed };
}
