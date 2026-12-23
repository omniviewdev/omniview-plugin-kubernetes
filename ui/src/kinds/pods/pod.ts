import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, flag, isObject, member, metadataOf, objects, text, type Json, type ObjectMeta } from '../object';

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
  readonly controller?: { readonly kind: string; readonly name: string };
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

const container = ({ name }: Json) => ({ name: text(name) });
const initContainer = ({ name, restartPolicy }: Json) => ({ name: text(name), restartPolicy: text(restartPolicy) });
const address = ({ ip }: Json) => ({ ip: text(ip) });
const condition = ({ type, status, reason }: Json): PodCondition => ({ type: text(type), status: text(status), reason: text(reason) });

function state(value: unknown): ContainerState | undefined {
  if (!isObject(value)) return undefined;
  const { running, waiting, terminated } = value;
  return {
    ...(isObject(running) ? { running } : {}),
    ...(isObject(waiting) ? { waiting: { reason: text(waiting.reason) } } : {}),
    ...(isObject(terminated)
      ? { terminated: { exitCode: count(terminated.exitCode), signal: count(terminated.signal), reason: text(terminated.reason) } }
      : {}),
  };
}

const containerStatus = (source: Json): ContainerStatus => ({
  name: text(source.name),
  ready: flag(source.ready),
  started: flag(source.started),
  restartCount: count(source.restartCount),
  state: state(source.state),
});

function podController(metadata: unknown): PodObject['controller'] {
  const owner = objects(member(metadata, 'ownerReferences'))?.find(({ controller }) => controller === true);
  const kind = text(owner?.kind);
  const name = text(owner?.name);
  return kind && name ? { kind, name } : undefined;
}

/** The Pod a record holds. A body that is not a Pod gives an empty one, never an error: one odd object must not take the list down. */
export function podObject(host: HostRecord): PodObject {
  const { body } = host.record;
  if (!isObject(body)) return {};

  const { metadata, spec, status } = body;
  return {
    metadata: metadataOf(metadata),
    controller: podController(metadata),
    spec: isObject(spec)
      ? {
          nodeName: text(spec.nodeName),
          containers: objects(spec.containers)?.map(container),
          initContainers: objects(spec.initContainers)?.map(initContainer),
        }
      : undefined,
    status: isObject(status)
      ? {
          phase: text(status.phase),
          qosClass: text(status.qosClass) || undefined,
          reason: text(status.reason),
          podIP: text(status.podIP),
          podIPs: objects(status.podIPs)?.map(address),
          conditions: objects(status.conditions)?.map(condition),
          containerStatuses: objects(status.containerStatuses)?.map(containerStatus),
          initContainerStatuses: objects(status.initContainerStatuses)?.map(containerStatus),
        }
      : undefined,
  };
}
