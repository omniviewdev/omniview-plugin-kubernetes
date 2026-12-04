import { valueToJSON, type HostRecord, type Value } from '@omniviewdev/runtime/ui/v1';

import { apiGroupOf, type ObjectMeta } from '../object';

// Decode only what the list shows. Labels and annotations stay in the record until a filter asks for them.

export type PodCondition = {
  readonly type?: string;
  readonly status?: string;
  readonly reason?: string;
};

export type ContainerState = {
  readonly running?: Record<string, unknown>;
  readonly waiting?: { readonly reason?: string };
  readonly terminated?: {
    readonly exitCode?: number;
    readonly signal?: number;
    readonly reason?: string;
  };
};

export type ContainerStatus = {
  readonly name?: string;
  readonly ready?: boolean;
  readonly started?: boolean;
  readonly restartCount?: number;
  readonly state?: ContainerState;
};

export type PodObject = {
  readonly metadata?: ObjectMeta;
  readonly controller?: { readonly group: string | undefined; readonly kind: string; readonly name: string };
  readonly spec?: {
    readonly nodeName?: string;
    readonly containers?: ReadonlyArray<{ readonly name?: string }>;
    readonly initContainers?: ReadonlyArray<{
      readonly name?: string;
      readonly restartPolicy?: string;
    }>;
  };
  readonly status?: {
    readonly phase?: string;
    readonly qosClass?: string;
    readonly reason?: string;
    readonly podIP?: string;
    readonly podIPs?: ReadonlyArray<{ readonly ip?: string }>;
    readonly conditions?: readonly PodCondition[];
    readonly containerStatuses?: readonly ContainerStatus[];
    readonly initContainerStatuses?: readonly ContainerStatus[];
  };
};

type ValueMap = Extract<Value, { kind: 'map' }>['value'];

const podMap = (value: Value | undefined): ValueMap | undefined =>
  value?.kind === 'map' ? value.value : undefined;

const podMember = (map: ValueMap | undefined, key: string): Value | undefined =>
  map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;

function textIn(map: ValueMap | undefined, key: string): string | undefined {
  const value = podMember(map, key);
  return value?.kind === 'string' || value?.kind === 'timestamp' ? value.value : undefined;
}

function countIn(map: ValueMap, key: string): number | undefined {
  const value = podMember(map, key);
  if (value?.kind === 'double') return value.value;
  if (value?.kind !== 'int64' && value?.kind !== 'uint64') return undefined;
  const count = Number(value.value);
  return Number.isSafeInteger(count) ? count : undefined;
}

function flagIn(map: ValueMap | undefined, key: string): boolean | undefined {
  const value = podMember(map, key);
  return value?.kind === 'bool' ? value.value : undefined;
}

function listIn<T>(map: ValueMap, key: string, decode: (item: ValueMap) => T): readonly T[] | undefined {
  const value = podMember(map, key);
  if (value?.kind !== 'list') return undefined;
  const result: T[] = [];
  for (const item of value.value) {
    if (item.kind === 'map') result.push(decode(item.value));
  }
  return result;
}

const container = (source: ValueMap) => ({ name: textIn(source, 'name') });
const initContainer = (source: ValueMap) => ({
  name: textIn(source, 'name'),
  restartPolicy: textIn(source, 'restartPolicy'),
});
const address = (source: ValueMap) => ({ ip: textIn(source, 'ip') });

function condition(source: ValueMap): PodCondition {
  return { type: textIn(source, 'type'), status: textIn(source, 'status'), reason: textIn(source, 'reason') };
}

function state(value: Value | undefined): ContainerState | undefined {
  const source = podMap(value);
  if (source === undefined) return undefined;

  const running = podMember(source, 'running');
  const waiting = podMap(podMember(source, 'waiting'));
  const terminated = podMap(podMember(source, 'terminated'));
  return {
    ...(running?.kind === 'map' ? { running: valueToJSON(running) as Record<string, unknown> } : {}),
    ...(waiting === undefined ? {} : { waiting: { reason: textIn(waiting, 'reason') } }),
    ...(terminated === undefined
      ? {}
      : {
          terminated: {
            exitCode: countIn(terminated, 'exitCode'),
            signal: countIn(terminated, 'signal'),
            reason: textIn(terminated, 'reason'),
          },
        }),
  };
}

function containerStatus(source: ValueMap): ContainerStatus {
  return {
    name: textIn(source, 'name'),
    ready: flagIn(source, 'ready'),
    started: flagIn(source, 'started'),
    restartCount: countIn(source, 'restartCount'),
    state: state(podMember(source, 'state')),
  };
}

function podController(metadata: ValueMap | undefined): PodObject['controller'] {
  const owners = podMember(metadata, 'ownerReferences');
  if (owners?.kind !== 'list') return undefined;
  for (const owner of owners.value) {
    if (owner.kind !== 'map' || flagIn(owner.value, 'controller') !== true) continue;
    const kind = textIn(owner.value, 'kind');
    const name = textIn(owner.value, 'name');
    return kind && name ? { group: apiGroupOf(textIn(owner.value, 'apiVersion')), kind, name } : undefined;
  }
  return undefined;
}

/** The Pod a record holds. A body that is not a Pod gives an empty one, never an error: one odd object must not take the list down. */
export function podObject(host: HostRecord): PodObject {
  const source = podMap(host.record.body);
  if (source === undefined) return {};

  const metadata = podMap(podMember(source, 'metadata'));
  const spec = podMap(podMember(source, 'spec'));
  const status = podMap(podMember(source, 'status'));
  return {
    metadata: metadata === undefined
      ? undefined
      : {
          name: textIn(metadata, 'name'),
          namespace: textIn(metadata, 'namespace'),
          creationTimestamp: textIn(metadata, 'creationTimestamp'),
          deletionTimestamp: textIn(metadata, 'deletionTimestamp'),
        },
    controller: podController(metadata),
    spec: spec === undefined
      ? undefined
      : {
          nodeName: textIn(spec, 'nodeName'),
          containers: listIn(spec, 'containers', container),
          initContainers: listIn(spec, 'initContainers', initContainer),
        },
    status: status === undefined
      ? undefined
      : {
          phase: textIn(status, 'phase'),
          qosClass: textIn(status, 'qosClass') || undefined,
          reason: textIn(status, 'reason'),
          podIP: textIn(status, 'podIP'),
          podIPs: listIn(status, 'podIPs', address),
          conditions: listIn(status, 'conditions', condition),
          containerStatuses: listIn(status, 'containerStatuses', containerStatus),
          initContainerStatuses: listIn(status, 'initContainerStatuses', containerStatus),
        },
  };
}
