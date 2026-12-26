import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { NamespaceScope } from '../../sidebar/scope';
import { useKindSource } from '../useKindRows';

// The Pods of a workload's namespace, and for a Deployment its ReplicaSets, as the host's followed lists have them. Which of them are the workload's is told by who owns them, never by a name.

export type WorkloadObjects = {
  /** `reading` until every list has an answer; `denied` and `failed` are said of the Pods, without which nothing here can be told. */
  readonly phase: 'reading' | 'ready' | 'denied' | 'failed';
  readonly pods: readonly HostRecord[];
  readonly sets: readonly HostRecord[];
};

const PODS = { type: 'k8s:/pods' };
const REPLICA_SETS = { type: 'k8s:apps/replicasets' };
const NONE: readonly HostRecord[] = [];

export function useWorkloadObjects(pluginID: string, connectionID: string | undefined, namespace: string | undefined, withSets: boolean): WorkloadObjects {
  const scope = useMemo((): NamespaceScope => ({ kind: 'oneOf', namespaces: namespace === undefined ? [] : [namespace] }), [namespace]);
  const read = namespace === undefined ? undefined : connectionID;
  const pods = useKindSource(PODS, { pluginID, connectionID: read, scope }).collection;
  const sets = useKindSource(REPLICA_SETS, { pluginID, connectionID: withSets ? read : undefined, scope }).collection;
  const phase = pods.state.phase;
  return {
    phase: phase === 'denied' ? 'denied' : phase === 'failed' || phase === 'unavailable' ? 'failed' : pods.data === undefined || phase !== 'ready' ? 'reading' : 'ready',
    pods: pods.data ?? NONE,
    sets: sets.data ?? NONE,
  };
}
