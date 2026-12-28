import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';
import { statusOf, type KindStatus } from '../status';
import { replicaSetState } from '../workload';

import { replicationControllerObject } from './object';

/** What the list holds of one ReplicationController. A field the object does not hold is undefined. */
export type ReplicationControllerRow = KindRow & {
  readonly desired: number | undefined;
  readonly current: number | undefined;
  readonly ready: number | undefined;
  readonly available: number | undefined;
  /** The word of the ReplicaSet's rule (`../workload.ts`), which keeps Pods the same way. */
  readonly status: KindStatus | undefined;
  readonly containers: readonly string[] | undefined;
  readonly images: readonly string[] | undefined;
  /** `key=value`, in the order of the keys, as kubectl prints a selector. */
  readonly selector: readonly string[] | undefined;
  /** `<type>=<status>`. */
  readonly conditions: readonly string[] | undefined;
};

const some = <T>(items: readonly T[]): readonly T[] | undefined => (items.length === 0 ? undefined : items);

export const {
  row: replicationControllerRow,
  rows: replicationControllerRows,
  searchText: replicationControllerSearchText,
  record: replicationControllerRecord,
} = rowModel(
  (host): ReplicationControllerRow => {
    const controller = replicationControllerObject(host);
    const { spec, status } = controller;
    const counted = spec?.replicas !== undefined && status !== undefined;
    const desired = counted ? spec.replicas : undefined;
    const ready = counted ? (status.readyReplicas ?? 0) : undefined;
    const available = counted ? (status.availableReplicas ?? 0) : undefined;
    return {
      ...identityOf(host, controller, false),
      desired,
      current: counted ? (status.replicas ?? 0) : undefined,
      ready,
      available,
      status: desired === undefined ? undefined : statusOf(replicaSetState({ desired, ready: ready!, available: available! })),
      containers: some((spec?.containers ?? []).flatMap(({ name }) => (name === undefined ? [] : [name]))),
      images: some((spec?.containers ?? []).flatMap(({ image }) => (image === undefined ? [] : [image]))),
      selector: some(Object.entries(spec?.selector ?? {}).map(([key, value]) => `${key}=${value}`).sort()),
      conditions: some((status?.conditions ?? []).flatMap(({ type, status: state }) => (type === undefined ? [] : [`${type}=${state ?? 'Unknown'}`]))),
    };
  },
  (row) => [row.name, row.namespace, row.status?.word, ...(row.images ?? []), ...(row.selector ?? [])],
  true,
);
