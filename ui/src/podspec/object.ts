import { count, isObject, objects, text, type Json } from '../kinds/object';

// What a Pod template says, and the decoder from an object of unknown shape to it. The template is the same in the spec of a Pod and in the template of a workload (`spec.template.spec`, and
// `spec.jobTemplate.spec.template.spec` for a CronJob), so one decoder serves every page that draws it. A record body is an exact `Value` tree, not a Kubernetes object: a field is kept only when it
// has the type the API gives it, so anything the object does not hold is absent here and stays absent downstream: nothing in this layer turns a missing field into 0, an empty string or a word.

/** Resource quantities by name, as the API writes them (`100m`, `64Mi`). */
export type Quantities = Readonly<Record<string, string>>;

export type ContainerPort = {
  readonly name?: string;
  readonly containerPort?: number;
  readonly protocol?: string;
};

export type VolumeMount = {
  readonly name: string;
  readonly mountPath: string;
  readonly readOnly: boolean;
  /** The path inside the volume that is mounted instead of its root (`subPath`, or `subPathExpr`, which the container's environment fills in). */
  readonly subPath?: string;
};

/** A container of the spec: a regular one, an init container or an ephemeral (debug) one. */
export type ContainerSpec = {
  readonly name: string;
  readonly image?: string;
  readonly restartPolicy?: string;
  readonly ports: readonly ContainerPort[];
  readonly requests: Quantities;
  readonly limits: Quantities;
  readonly mounts: readonly VolumeMount[];
};

export type VolumeSpec = {
  readonly name: string;
  /** The key of the volume's source (`configMap`, `emptyDir`, ...): the one key that is not `name`. */
  readonly kind?: string;
  /** The source's own fields. */
  readonly source: Readonly<Record<string, unknown>>;
};

/** The containers a template runs and the volumes it declares, with the service account its Pods run as. */
export type PodSpecDetail = {
  readonly serviceAccountName?: string;
  /** Undefined when the object holds no list at all: no count of containers is then known. */
  readonly containers?: readonly ContainerSpec[];
  readonly initContainers?: readonly ContainerSpec[];
  readonly ephemeralContainers?: readonly ContainerSpec[];
  readonly volumes: readonly VolumeSpec[];
};

/** A string-to-string map (quantities): the entries whose value is a string, in the object's order. */
function strings(value: unknown): Quantities {
  return isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {};
}

function containerSpec(source: Json): ContainerSpec {
  const resources = isObject(source.resources) ? source.resources : {};
  return {
    name: text(source.name) ?? '',
    image: text(source.image),
    restartPolicy: text(source.restartPolicy),
    ports: (objects(source.ports) ?? []).map((port) => ({ name: text(port.name), containerPort: count(port.containerPort), protocol: text(port.protocol) })),
    requests: strings(resources.requests),
    limits: strings(resources.limits),
    mounts: (objects(source.volumeMounts) ?? []).map((mount) => ({
      name: text(mount.name) ?? '',
      mountPath: text(mount.mountPath) ?? '',
      readOnly: mount.readOnly === true,
      subPath: text(mount.subPath) ?? text(mount.subPathExpr),
    })),
  };
}

function volumeSpec(source: Json): VolumeSpec {
  const kind = Object.keys(source).find((key) => key !== 'name');
  const body = kind === undefined ? undefined : source[kind];
  return { name: text(source.name) ?? '', kind, source: isObject(body) ? body : {} };
}

/** What a template says of the Pods it makes: the `spec` of a Pod, or `spec.template.spec` of a workload. An object that is not one gives an empty template, never an error. */
export function podSpecOf(value: unknown): PodSpecDetail {
  const specification = isObject(value) ? value : {};
  return {
    serviceAccountName: text(specification.serviceAccountName),
    containers: objects(specification.containers)?.map(containerSpec),
    initContainers: objects(specification.initContainers)?.map(containerSpec),
    ephemeralContainers: objects(specification.ephemeralContainers)?.map(containerSpec),
    volumes: (objects(specification.volumes) ?? []).map(volumeSpec),
  };
}

/** The kind a claim template is given as a volume: the API's own name for the list it comes from (`spec.volumeClaimTemplates`). */
export const CLAIM_TEMPLATE = 'volumeClaimTemplate';

/**
 * The claim templates of a workload (`spec.volumeClaimTemplates`, which a StatefulSet has and no other workload does), as the volumes its Pods get: each is named by its metadata and says the spec of its claim. A container mounts
 * one by its name, as it mounts a volume of the template, so the mounts of a claim template are found the same way.
 */
export function claimTemplatesOf(value: unknown): readonly VolumeSpec[] {
  return (objects(value) ?? []).map((claim) => ({ name: text(isObject(claim.metadata) ? claim.metadata.name : undefined) ?? '', kind: CLAIM_TEMPLATE, source: isObject(claim.spec) ? claim.spec : {} }));
}
