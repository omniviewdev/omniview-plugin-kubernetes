import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { jsonToValue, runAction, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useRef } from 'react';

import { workloadLogsCommand } from '../logs/workload/command';

import { daemonSetDefinition } from './daemonsets/definition';
import { daemonSetPodCounts } from './daemonsets/detail';
import type { KindDefinition, KindRow } from './definition';
import { deploymentDefinition } from './deployments/definition';
import { deploymentPodCounts } from './deployments/detail';
import { useKindObject } from './detail/useKindObject';
import { jobDefinition } from './jobs/definition';
import { jobPodCounts } from './jobs/detail';
import { member } from './object';
import { replicaSetDefinition } from './replicasets/definition';
import { replicaSetPodCounts } from './replicasets/detail';
import { statefulSetDefinition } from './statefulsets/definition';
import { statefulSetPodCounts } from './statefulsets/detail';

// One press on a page that is not the workload's own: its Logs or its restart. The page holds no record of the workload, and both need the one that the host has now, so it is read at the press, for as long as the press takes.

/** What is needed of a kind: where its page is, and the counts of its status that are Pods. Every one of these has a page of one object. */
const known = <TRow extends KindRow>({ kind, type, tile, detail }: KindDefinition<TRow>, podCounts: readonly string[]) => ({ kind, type, tile, detail: detail!, podCounts });
const kinds = {
  Deployment: known(deploymentDefinition, deploymentPodCounts), StatefulSet: known(statefulSetDefinition, statefulSetPodCounts), DaemonSet: known(daemonSetDefinition, daemonSetPodCounts),
  ReplicaSet: known(replicaSetDefinition, replicaSetPodCounts), Job: known(jobDefinition, jobPodCounts),
} as const;

/** The restart that the page of a workload has too: Activity follows its rollout. `rollout-restart` tells of none. */
const RESTART = 'restart', PATIENCE = 15_000;

export type WorkloadTaskProps = {
  readonly plugin: string;
  readonly connection: string;
  /** What the frame calls the connection. */
  readonly scope: string;
  readonly panel: PanelHostV1 | undefined;
  readonly task: 'logs' | 'restart';
  readonly kind: keyof typeof kinds;
  readonly namespace: string;
  readonly name: string;
  /** Whose the workload is, when it is not of who asks. It is asked of the record that the press acts on. */
  readonly stranger?: ((body: unknown) => string | undefined) | undefined;
  /** The press is over. `why`: what kept it from being done. */
  readonly done: (why?: string) => void;
};

/** Does one task on the workload as it is now, and tells that it is over. It draws nothing. */
export function WorkloadTask({ plugin, connection, scope, panel, task, kind, namespace, name, stranger, done }: WorkloadTaskProps) {
  const definition = kinds[kind];
  const { state, failure, currentRecord, readableRecord } = useKindObject(definition, { pluginID: plugin, connectionID: connection, namespace, name });
  const record = currentRecord ?? readableRecord, began = useRef(false);
  const lost = record !== undefined ? undefined
    : state.kind === 'empty' ? `${kind} ${name} not found`
    : state.kind === 'denied' ? `No access to ${kind} ${name}`
    : failure !== undefined || ['failed', 'unsupported', 'unreachable', 'not-found', 'needs-sign-in', 'disconnected'].includes(state.kind) ? `${kind} ${name} could not be read` : undefined;
  useEffect(() => {
    if (began.current || (record === undefined && lost === undefined)) return;
    began.current = true;
    const other = record && stranger?.(record.record.body), body = record?.record.body;
    if (record === undefined) done(lost);
    else if (other !== undefined) done(`${kind} ${name} ${other}`);
    // Kubernetes takes the restart of a paused Deployment, and restarts nothing.
    else if (task === 'restart' && member(member(body, 'spec'), 'paused') === true) done(`${kind} ${name} is paused`);
    else if (task === 'logs') openLogsOf(record);
    else void restart(record).then(done);

    function openLogsOf(found: HostRecord) {
      const { onSelect, disabledReason } = workloadLogsCommand({ plugin, panel, kind: definition, record: found, podCounts: definition.podCounts, namespace, name, scope, route: { page: definition.detail.page, connection, params: { namespace, name } } });
      if (disabledReason === undefined) onSelect();
      done(disabledReason);
    }
    /** The host asks the person. A no, or a question that was closed, is no failure. It answers when the restart began: how that goes is told in Activity. */
    async function restart({ route, record: { reference } }: HostRecord) {
      const outcome = await runAction({ pluginID: plugin, request: { route, reference, action: RESTART, input: jsonToValue({}) } });
      return outcome.status === 'error' ? `${kind} ${name} not restarted: ${outcome.message.replace(/\.$/, '')}` : undefined;
    }
  }, [record, lost, task, plugin, panel, definition, namespace, name, scope, connection, kind, stranger, done]);
  // A read that never ends would hold every other press.
  useEffect(() => {
    const late = setTimeout(() => { if (!began.current) { began.current = true; done(`${kind} ${name} did not answer`); } }, PATIENCE);
    return () => { clearTimeout(late); };
  }, [kind, name, done]);
  return null;
}
