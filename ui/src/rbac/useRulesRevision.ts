import { jsonToValue, useBinding, valueToJSON, type HostRecord, type ReadBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo } from 'react';

import { useFreshAnswer } from '../graphRefresh';

import { object } from './read';
import { WORKLOAD_RBAC_ACTION, workloadRevisionInput, type WorkloadSelection } from './workloadRead';

/** Which rules the review was read from, as the plugin says it, and whether the host keeps that current. */
export type RulesRevision = {
  /** The revision of the Roles, ClusterRoles and bindings the answer was made from: unequal revisions are different rules. Undefined until the host has an answer it stands behind. */
  readonly revision: string | undefined;
  /** The host runs the review again when a Role, a ClusterRole or one of their bindings changes, so that `revision` moves on its own. When it does not, the answer is what the cluster said when the host last read it. */
  readonly following: boolean;
  /** The host has not told an answer yet (or is reading it again): nothing is known of whether it is followed, and nothing says it is not. */
  readonly pending: boolean;
  /** Asks the host to read the review again (it reads an upstream at most once in 5 s). A request the host declines is no failure of the page. */
  readonly refresh: () => void;
};

/**
 * The page's word that the rules moved on. The review (`kubernetes.workload-rbac-permissions.v1`) declares that it follows the RBAC kinds, so the host runs it again, at most once a second, when a Role, a ClusterRole or one of their bindings is added,
 * changed or removed, and tells the new answer. This reads it as a `read` binding for a window of one target and tells only the revision of the rules the answer was made from: the Permissions tab reads its windows itself and compares what
 * they were made from with this. The binding is open only while the tab is, and nothing asks again but `refresh`: no timer does.
 *
 * What the host took back (a denial, an object that is gone or made again) is told again only by a delivery that follows it, as for every binding.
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
  const { answer, state: told } = useFreshAnswer(identity, data, state, generation);
  const ready = binding !== undefined && told.phase === 'ready';
  const revision = useMemo(() => {
    const json = ready && answer !== undefined ? valueToJSON(answer) : undefined;
    return object(json) && typeof json.rulesRevision === 'string' && json.rulesRevision !== '' ? json.rulesRevision : undefined;
  }, [ready, answer]);
  const ask = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return { revision, following: revision !== undefined && told.freshness === 'live', pending: binding !== undefined && (told.phase === 'idle' || told.phase === 'loading'), refresh: ask };
}
