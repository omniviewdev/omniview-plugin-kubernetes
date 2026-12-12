import { valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';

import { podSpecOf, type PodSpecDetail, type Quantities } from '../../podspec/object';

// The part of a Pod that its page reads, and the decoder from a record body (`Value`) to it. A record body is an exact `Value` tree, not a Kubernetes object: `valueToJSON` is
// the presentation projection (integers become numbers, timestamps stay strings). Anything the object does not hold is absent here, and stays absent downstream: nothing
// in this layer turns a missing field into 0, an empty string or a word. The type is a superset of the list's narrower `PodObject` (`../../kinds/pods/pod.ts`), so the
// list's rules (kubectl's STATUS word, the ready count) read a `PodDetail` as they read a row's object, and `model.test.ts` ("every Pod of the list fixtures") holds the two to the same answers.

export type ContainerStateDetail = {
  readonly running?: { readonly startedAt?: string };
  readonly waiting?: { readonly reason?: string; readonly message?: string };
  readonly terminated?: {
    readonly exitCode?: number;
    readonly signal?: number;
    readonly reason?: string;
    readonly message?: string;
    readonly startedAt?: string;
    readonly finishedAt?: string;
  };
};

export type ContainerStatusDetail = {
  readonly name?: string;
  readonly containerID?: string;
  /** The image as the runtime named it when it pulled it, and the digest it resolved it to (`sha256:…`, or `repository@sha256:…`). */
  readonly image?: string;
  readonly imageID?: string;
  readonly ready?: boolean;
  readonly started?: boolean;
  /** The signal the container is stopped with, as the kubelet reports it (the spec's, or the image's own); absent on a cluster that does not report it. */
  readonly stopSignal?: string;
  readonly restartCount?: number;
  readonly state?: ContainerStateDetail;
  readonly lastState?: ContainerStateDetail;
  /** The user and the groups the runtime started the container with. */
  readonly user?: { readonly uid?: number; readonly gid?: number; readonly supplementalGroups: readonly number[] };
  /** What the container is held to now, and what the node set aside for it. */
  readonly resources?: { readonly requests: Quantities; readonly limits: Quantities };
  readonly allocatedResources?: Quantities;
  readonly volumeMounts?: ReadonlyArray<{ readonly name: string; readonly mountPath: string; readonly readOnly?: boolean; readonly recursiveReadOnly?: string }>;
};

export type PodCondition = {
  readonly type?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly lastTransitionTime?: string;
};

export type OwnerReference = {
  readonly kind?: string;
  readonly name?: string;
  readonly controller?: boolean;
};

export type PodDetail = {
  readonly metadata: {
    readonly name?: string;
    readonly namespace?: string;
    readonly uid?: string;
    readonly creationTimestamp?: string;
    readonly deletionTimestamp?: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly annotations: Readonly<Record<string, string>>;
    readonly ownerReferences: readonly OwnerReference[];
  };
  /** What the Pod's template says (its containers and volumes, everything it says of where and how the Pod runs, `../../podspec/object.ts`), and the Node it was scheduled to. */
  readonly spec: PodSpecDetail;
  readonly status: {
    readonly phase?: string;
    readonly reason?: string;
    readonly podIP?: string;
    readonly podIPs?: ReadonlyArray<{ readonly ip?: string }>;
    readonly hostIP?: string;
    readonly hostIPs?: ReadonlyArray<{ readonly ip?: string }>;
    readonly nominatedNodeName?: string;
    readonly qosClass?: string;
    readonly startTime?: string;
    readonly conditions?: readonly PodCondition[];
    readonly containerStatuses?: readonly ContainerStatusDetail[];
    readonly initContainerStatuses?: readonly ContainerStatusDetail[];
    readonly ephemeralContainerStatuses?: readonly ContainerStatusDetail[];
  };
};

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const flag = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
const objects = (value: unknown): readonly Json[] | undefined => (Array.isArray(value) ? value.filter(isObject) : undefined);

/** A string-to-string map (labels, annotations): the entries whose value is a string, in the object's order. */
function strings(value: unknown): Readonly<Record<string, string>> {
  return isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {};
}

function state(value: unknown): ContainerStateDetail | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  const { running, waiting, terminated } = value;
  return {
    ...(isObject(running) ? { running: { startedAt: text(running.startedAt) } } : {}),
    ...(isObject(waiting) ? { waiting: { reason: text(waiting.reason), message: text(waiting.message) } } : {}),
    ...(isObject(terminated)
      ? {
        terminated: {
          exitCode: count(terminated.exitCode),
          signal: count(terminated.signal),
          reason: text(terminated.reason),
          message: text(terminated.message),
          startedAt: text(terminated.startedAt),
          finishedAt: text(terminated.finishedAt),
        },
      }
      : {}),
  };
}

/** A list of numbers; the entries that are not numbers are left out. */
const numbers = (value: unknown): readonly number[] => (Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === 'number') : []);

function containerUser(value: unknown): ContainerStatusDetail['user'] {
  const linux = isObject(value) && isObject(value.linux) ? value.linux : undefined;
  return linux === undefined ? undefined : { uid: count(linux.uid), gid: count(linux.gid), supplementalGroups: numbers(linux.supplementalGroups) };
}

function containerStatus(source: Json): ContainerStatusDetail {
  const resources = source.resources;
  return {
    name: text(source.name),
    containerID: text(source.containerID),
    image: text(source.image),
    imageID: text(source.imageID),
    ready: flag(source.ready),
    started: flag(source.started),
    stopSignal: text(source.stopSignal),
    restartCount: count(source.restartCount),
    state: state(source.state),
    lastState: state(source.lastState),
    user: containerUser(source.user),
    resources: isObject(resources) ? { requests: strings(resources.requests), limits: strings(resources.limits) } : undefined,
    allocatedResources: isObject(source.allocatedResources) ? strings(source.allocatedResources) : undefined,
    volumeMounts: objects(source.volumeMounts)?.map((mount) => ({
      name: text(mount.name) ?? '',
      mountPath: text(mount.mountPath) ?? '',
      readOnly: flag(mount.readOnly),
      recursiveReadOnly: text(mount.recursiveReadOnly),
    })),
  };
}

function ownerReference(source: Json): OwnerReference {
  return { kind: text(source.kind), name: text(source.name), controller: flag(source.controller) };
}

function condition(source: Json): PodCondition {
  return {
    type: text(source.type),
    status: text(source.status),
    reason: text(source.reason),
    message: text(source.message),
    lastTransitionTime: text(source.lastTransitionTime),
  };
}

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function toPodDetail(value: unknown): PodDetail {
  const { metadata, spec, status } = isObject(value) ? value : ({} as Json);
  const meta = isObject(metadata) ? metadata : {};
  const specification = isObject(spec) ? spec : {};
  const observed = isObject(status) ? status : {};
  return {
    metadata: {
      name: text(meta.name),
      namespace: text(meta.namespace),
      uid: text(meta.uid),
      creationTimestamp: text(meta.creationTimestamp),
      deletionTimestamp: text(meta.deletionTimestamp),
      labels: strings(meta.labels),
      annotations: strings(meta.annotations),
      ownerReferences: (objects(meta.ownerReferences) ?? []).map(ownerReference),
    },
    spec: podSpecOf(specification),
    status: {
      phase: text(observed.phase),
      reason: text(observed.reason),
      podIP: text(observed.podIP),
      podIPs: objects(observed.podIPs)?.map((address) => ({ ip: text(address.ip) })),
      hostIP: text(observed.hostIP),
      hostIPs: objects(observed.hostIPs)?.map((address) => ({ ip: text(address.ip) })),
      nominatedNodeName: text(observed.nominatedNodeName),
      qosClass: text(observed.qosClass),
      startTime: text(observed.startTime),
      conditions: objects(observed.conditions)?.map(condition),
      containerStatuses: objects(observed.containerStatuses)?.map(containerStatus),
      initContainerStatuses: objects(observed.initContainerStatuses)?.map(containerStatus),
      ephemeralContainerStatuses: objects(observed.ephemeralContainerStatuses)?.map(containerStatus),
    },
  };
}

// Decoded once per record OBJECT: the source view keeps every unchanged record as the same object, so a live update decodes only the Pod that changed.
const decoded = new WeakMap<HostRecord, PodDetail>();

/** The Pod a record holds. A body that is not a Pod gives an empty one, never an error. */
export function podDetail(host: HostRecord): PodDetail {
  let pod = decoded.get(host);
  if (pod === undefined) {
    pod = toPodDetail(valueToJSON(host.record.body));
    decoded.set(host, pod);
  }

  return pod;
}
