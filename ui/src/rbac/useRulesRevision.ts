import { jsonToValue, useBinding, valueToJSON, type HostRecord, type ReadBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo, useState } from 'react';

import { mayBeRefusal, useFreshRead } from '../graphRefresh';

import { object } from './read';
import type { Failure } from './usePermissionWindow';
import { WORKLOAD_RBAC_ACTION, workloadRevisionInput, type WorkloadSelection } from './workloadRead';

/** Which rules the review was read from, as the plugin says it, and whether the host keeps that current. */
export type RulesRevision = {
  /** The revision of the Roles, ClusterRoles and bindings the answer was made from: unequal revisions are different rules. Undefined until the host has an answer it stands behind. */
  readonly revision: string | undefined;
  /** The delivery that `revision` came from (`BindingResult.generation`). The host tells an answer that equals the last one only after something else was told, so deliveries, not revisions, say whether the host has spoken since a window was read. */
  readonly generation: number | undefined;
  /** The host runs the review again when a Role, a ClusterRole or one of their bindings changes, so that `revision` moves on its own, and the review says it follows every kind it reads. When it does not, the answer is what the cluster said when the host last read it. */
  readonly following: boolean;
  /** The host has not told an answer yet (or is reading it again): nothing is known of whether it is followed, and nothing says it is not. */
  readonly pending: boolean;
  /**
   * The host took the answer back (the person may not read it, or the object is gone or another's), or a run failed in a way that may be a refusal: the grants a page holds are not to be drawn, and nothing is to be read until the host delivers again.
   * It says why, in the words of the Permissions tab.
   */
  readonly withdrawn: Failure | undefined;
  /** Asks the host to read the review again (it reads an upstream at most once in 5 s). A request the host declines is no failure of the page. */
  readonly refresh: () => void;
};

function withdrawal(phase: string, refusal: boolean): Failure | undefined {
  switch (phase) {
    case 'denied':
      return 'denied';
    case 'not-found':
      return 'removed';
    case 'replaced':
      return 'changed';
    default:
      return refusal ? 'failed' : undefined;
  }
}

/**
 * The page's word that the rules moved on. The review (`kubernetes.workload-rbac-permissions.v1`) declares that it follows the RBAC kinds, so the host runs it again, at most once a second, when a Role, a ClusterRole or one of their bindings is added,
 * changed or removed, and tells the new answer. This reads it as a `read` binding for a window of one target and tells only the revision of the rules the answer was made from: the Permissions tab reads its windows itself and compares what
 * they were made from with this. The binding is open only while the tab is, and nothing asks again but `refresh`: no timer does.
 *
 * What the host took back, and a run that failed in a way that may be a refusal, is `withdrawn` until a delivery that follows it, as for every binding.
 */
export function useRulesRevision({ pluginID, record, version, selection }: {
  readonly pluginID: string;
  readonly record: HostRecord | undefined;
  readonly version: string;
  readonly selection: WorkloadSelection;
}): RulesRevision {
  const route = record?.route;
  const reference = record?.record.reference;
  const input = useMemo(() => JSON.stringify(workloadRevisionInput(version, selection)), [version, selection]);
  const binding = useMemo<ReadBinding | undefined>(
    () => (route === undefined || reference === undefined
      ? undefined
      : { source: 'read', plugin: pluginID, action: WORKLOAD_RBAC_ACTION, target: { route, reference }, params: jsonToValue(JSON.parse(input)) }),
    [pluginID, route, reference, input],
  );
  const { data, state, generation, refresh } = useBinding(binding);
  const identity = JSON.stringify([reference?.address, reference?.incarnation, input]);
  const { answer, state: told } = useFreshRead(identity, data, state, generation);
  const ready = binding !== undefined && told.phase === 'ready';
  const json = useMemo(() => (ready && answer !== undefined ? valueToJSON(answer) : undefined), [ready, answer]);
  const revision = object(json) && typeof json.rulesRevision === 'string' && json.rulesRevision !== '' ? json.rulesRevision : undefined;
  const followsAll = object(json) && json.followsAll === true;
  // Why the grants were withdrawn is kept for the readiness the runtime still reports before the host delivers: a ready state on a delivery that is not new says `loading` here, and the reason has not changed.
  const [why, setWhy] = useState<{ readonly identity: string; readonly failure: Failure } | undefined>(undefined);
  const now = binding === undefined ? undefined : withdrawal(state.phase, mayBeRefusal(state));
  if (now !== undefined && (why?.identity !== identity || why.failure !== now)) {
    setWhy({ identity, failure: now });
  } else if (now === undefined && why !== undefined && (why.identity !== identity || (state.phase === 'ready' && told.phase === 'ready'))) {
    setWhy(undefined);
  }

  const latched = binding !== undefined && state.phase === 'ready' && told.phase !== 'ready';
  const withdrawn = now ?? (latched && why?.identity === identity ? why.failure : undefined);
  const ask = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return {
    revision,
    generation: revision === undefined ? undefined : generation,
    following: revision !== undefined && followsAll && told.freshness === 'live',
    pending: binding !== undefined && withdrawn === undefined && (told.phase === 'idle' || told.phase === 'loading'),
    withdrawn,
    refresh: ask,
  };
}
