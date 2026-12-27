import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { NamespaceScope } from '../../sidebar/scope';
import { useKindSource } from '../useKindRows';

// The Pods of a workload's namespace, and for a Deployment its ReplicaSets, as the host's followed lists have them. Which of them are the workload's is told by who owns them, never by a name.

export type WorkloadObjects = {
  /** `reading` until every list has an answer; `denied` and `failed` are said of the list that `untold` names, without which nothing of the Pods can be told. */
  readonly phase: 'reading' | 'ready' | 'denied' | 'failed';
  readonly untold?: 'Pods' | 'ReplicaSets' | undefined;
  readonly pods: readonly HostRecord[];
  readonly sets: readonly HostRecord[];
};

// Whole objects: a page tells of them by more than their own lists show.
const PODS = { type: 'k8s:/pods' };
const REPLICA_SETS = { type: 'k8s:apps/replicasets' };
const NONE: readonly HostRecord[] = [];

export function useWorkloadObjects(pluginID: string, connectionID: string | undefined, namespace: string | undefined, withSets: boolean): WorkloadObjects {
  const scope = useMemo((): NamespaceScope => ({ kind: 'oneOf', namespaces: namespace === undefined ? [] : [namespace] }), [namespace]);
  const read = namespace === undefined ? undefined : connectionID;
  const pods = useKindSource(PODS, { pluginID, connectionID: read, scope }).collection;
  const sets = useKindSource(REPLICA_SETS, { pluginID, connectionID: withSets ? read : undefined, scope }).collection;
  const of = phaseOf(pods);
  const ofSets = withSets ? phaseOf(sets) : 'ready';
  const refused = (phase: WorkloadObjects['phase']) => phase === 'denied' || phase === 'failed';
  const untold = refused(of) ? 'Pods' : refused(ofSets) ? 'ReplicaSets' : undefined;
  return {
    phase: refused(of) ? of : refused(ofSets) ? ofSets : of === 'reading' || ofSets === 'reading' ? 'reading' : 'ready',
    ...(untold === undefined ? {} : { untold }),
    pods: pods.data ?? NONE,
    sets: sets.data ?? NONE,
  };
}

/**
 * A list that is read again keeps the rows of its last answer (`generation` above 0) until the new ones arrive, so that what the page said of them stays. Rows that are a part of the list (a first read, `generation` 0, or `partial` coverage) are no answer, and a list with none kept is not said to be empty.
 */
function phaseOf({ state: { phase, coverage }, data, generation }: Pick<ReturnType<typeof useKindSource>['collection'], 'state' | 'data' | 'generation'>): WorkloadObjects['phase'] {
  if (phase === 'denied') {
    return 'denied';
  }

  if (phase === 'failed' || phase === 'unavailable') {
    return 'failed';
  }

  return data !== undefined && (phase === 'ready' || (phase === 'loading' && generation > 0 && coverage !== 'partial' && data.length > 0)) ? 'ready' : 'reading';
}
