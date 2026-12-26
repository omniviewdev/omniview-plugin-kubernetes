import type { StackBarPart } from '@omniviewdev/kit';
import type { DetailSection, DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { Resolve } from '../definition';
import { member, objects, text } from '../object';

// How a rollout stands: the Pods of the new revision beside those of the old one, and the ReplicaSets of a Deployment with the current one marked.

export type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet';

const ROLLOUT_PRIORITY = 11;
const SETS_PRIORITY = 14;

const metadataOf = (record: HostRecord) => member(record.record.body, 'metadata');
const annotation = (record: HostRecord, name: string) => text(member(member(metadataOf(record), 'annotations'), name));
export const uidOf = (record: HostRecord): string | undefined => text(member(metadataOf(record), 'uid'));
export const controllerOf = (record: HostRecord): string | undefined => text(objects(member(metadataOf(record), 'ownerReferences'))?.find((owner) => owner.controller === true)?.uid);
const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);
const REVISION = 'deployment.kubernetes.io/revision';

const ready = (pod: HostRecord): boolean => objects(member(member(pod.record.body, 'status'), 'conditions'))?.some((condition) => condition.type === 'Ready' && condition.status === 'True') === true;

/** How many Pods the workload is to have. */
export function desiredOf(kind: WorkloadKind, workload: HostRecord): number {
  const spec = member(workload.record.body, 'spec');
  const replicas = member(spec, 'replicas');
  return kind === 'DaemonSet' ? count(member(member(workload.record.body, 'status'), 'desiredNumberScheduled')) : typeof replicas === 'number' ? replicas : 1;
}

/** Whether a Pod is of the revision the workload is to run: nothing where that cannot be told. */
function newness(kind: WorkloadKind, workload: HostRecord, sets: readonly HostRecord[]): (pod: HostRecord) => boolean | undefined {
  if (kind === 'Deployment') {
    const revision = annotation(workload, REVISION);
    const current = sets.find((set) => annotation(set, REVISION) === revision);
    const uid = current === undefined ? undefined : uidOf(current);
    return (pod) => (uid === undefined ? undefined : controllerOf(pod) === uid);
  }

  const wanted = kind === 'StatefulSet' ? text(member(member(workload.record.body, 'status'), 'updateRevision')) : annotation(workload, 'deprecated.daemonset.template.generation');
  const label = kind === 'StatefulSet' ? 'controller-revision-hash' : 'pod-template-generation';
  return (pod) => (wanted === undefined ? undefined : text(member(member(metadataOf(pod), 'labels'), label)) === wanted);
}

/** The bar of the rollout. `pods` are the workload's, or nothing while they are read. */
export function rolloutSection(kind: WorkloadKind, workload: HostRecord, pods: readonly HostRecord[] | undefined, sets: readonly HostRecord[]): DetailSection | undefined {
  const desired = desiredOf(kind, workload);
  if (desired === 0 && (pods?.length ?? 0) === 0) {
    return undefined;
  }

  const isNew = newness(kind, workload, sets);
  const sides = (pods ?? []).map((pod) => ({ old: isNew(pod) === false, ready: ready(pod) }));
  const older = sides.some(({ old }) => old);
  const part = (old: boolean, is: boolean, label: string, tone: StackBarPart['tone']): StackBarPart => ({ label, value: sides.filter((side) => side.old === old && side.ready === is).length, tone });
  const parts = [
    part(false, true, older ? 'New, ready' : 'Ready', 'success'),
    part(false, false, older ? 'New, not ready' : 'Not ready', 'warning'),
    part(true, true, 'Old, ready', 'info'),
    part(true, false, 'Old, not ready', 'error'),
  ].filter(({ value }) => value > 0);
  const revision = kind === 'Deployment' ? annotation(workload, REVISION) : undefined;
  return {
    id: 'rollout',
    kind: 'bar',
    title: 'Rollout',
    placement: 'main',
    priority: ROLLOUT_PRIORITY,
    ...(revision === undefined ? {} : { label: `Revision ${revision}` }),
    // With no part the host draws no card, and everything under it would move up once the Pods are read.
    parts: pods === undefined || parts.length === 0 ? [{ label: pods === undefined ? 'Reading Pods' : 'No Pods', value: 0, tone: 'neutral' }] : parts,
    max: Math.max(desired, sides.length),
    legend: 'row',
  };
}

type SetRow = { readonly reading?: true; readonly key: string; readonly revision: string; readonly name: string; readonly current: boolean; readonly whole: boolean; readonly ready: number; readonly replicas: number; readonly empty: boolean; readonly createdAt: number; readonly to: ReturnType<Resolve> | undefined };

const columns = (): DetailTableSection<SetRow>['columns'] => [
  { id: 'revision', header: 'Revision', width: 90, cell: ({ revision, reading }) => (reading ? { kind: 'none' } : { kind: 'text', text: revision }) },
  { id: 'name', header: 'ReplicaSet', cell: ({ name, to }) => (to === undefined ? { kind: 'text', text: name } : { kind: 'ref', text: name, to }) },
  { id: 'state', header: 'State', width: 120, cell: ({ current, whole, reading }) => (reading ? { kind: 'none' } : current ? { kind: 'status', label: 'Current', role: whole ? 'healthy' : 'progress' } : { kind: 'text', text: 'Old' }) },
  { id: 'pods', header: 'Pods ready', width: 110, align: 'end', cell: ({ ready: up, replicas, reading }) => (reading ? { kind: 'none' } : { kind: 'text', text: replicas === 0 ? '0' : `${up}/${replicas}` }) },
  { id: 'age', header: 'Age', width: 80, align: 'end', cell: ({ createdAt }) => (Number.isFinite(createdAt) ? { kind: 'age', at: createdAt } : { kind: 'none' }) },
];
const COLUMNS = columns();

/** The table while the lists are read: as many rows as a Deployment then shows, one at rest and its old set too while a rollout is under way. */
export function replicaSetsToCome(workload: HostRecord): DetailSection | undefined {
  const desired = desiredOf('Deployment', workload);
  if (desired === 0) {
    return undefined;
  }

  const status = member(workload.record.body, 'status');
  const updated = count(member(status, 'updatedReplicas'));
  // An old set still runs while a new Pod is yet to be made, or beside one that was made and cannot start.
  const rolling = Number(annotation(workload, REVISION)) > 1 && (updated < desired || count(member(status, 'replicas')) > updated);
  const row = (key: string, name: string): SetRow => ({ reading: true, key, revision: '', name, current: false, whole: false, ready: 0, replicas: 0, empty: false, createdAt: Number.NaN, to: undefined });
  const section: DetailTableSection<SetRow> = {
    id: 'replicasets',
    kind: 'table',
    title: 'ReplicaSets',
    priority: SETS_PRIORITY,
    columns: COLUMNS,
    rows: rolling ? [row('reading', 'Reading ReplicaSets'), row('reading-old', '')] : [row('reading', 'Reading ReplicaSets')],
    getRowKey: ({ key }) => key,
  };
  return section;
}

/** The ReplicaSets of a Deployment, the newest first, with the old ones that have no Pods put away until `all` asks for them. */
export function replicaSetsSection(workload: HostRecord, sets: readonly HostRecord[], resolve: Resolve | undefined, all: boolean, onToggle: () => void): DetailSection | undefined {
  if (sets.length === 0) {
    return undefined;
  }

  const revision = annotation(workload, REVISION);
  const namespace = text(member(metadataOf(workload), 'namespace'));
  const rows = sets
    .map((set): SetRow => {
      const status = member(set.record.body, 'status');
      const name = text(member(metadataOf(set), 'name')) ?? '';
      const current = annotation(set, REVISION) === revision;
      const replicas = count(member(status, 'replicas'));
      return {
        key: uidOf(set) ?? name,
        revision: annotation(set, REVISION) ?? '',
        name,
        current,
        // Every Pod that it has, or is to have, is ready.
        whole: count(member(status, 'readyReplicas')) >= Math.max(replicas, count(member(member(set.record.body, 'spec'), 'replicas'))),
        ready: count(member(status, 'readyReplicas')),
        replicas,
        empty: !current && replicas === 0 && count(member(member(set.record.body, 'spec'), 'replicas')) === 0,
        createdAt: Date.parse(text(member(metadataOf(set), 'creationTimestamp')) ?? ''),
        to: resolve?.({ kind: 'ReplicaSet', name, namespace }),
      };
    })
    .sort((a, b) => Number(b.revision) - Number(a.revision));
  const empty = rows.filter((row) => row.empty).length;
  const section: DetailTableSection<SetRow> = {
    id: 'replicasets',
    kind: 'table',
    title: 'ReplicaSets',
    count: rows.length,
    priority: SETS_PRIORITY,
    ...(empty === 0 ? {} : { action: { label: all ? 'Hide empty' : `Show ${empty.toLocaleString('en-US')} empty`, onSelect: onToggle } }),
    columns: COLUMNS,
    rows: all ? rows : rows.filter((row) => !row.empty),
    getRowKey: ({ key }) => key,
  };
  return section;
}
