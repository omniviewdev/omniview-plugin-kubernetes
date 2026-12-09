import { count, flag, isObject, objects, text, type Json } from '../kinds/object';

// What a Pod template says, and the decoder from an object of unknown shape to it. The template is the same in the spec of a Pod and in the template of a workload (`spec.template.spec`, and
// `spec.jobTemplate.spec.template.spec` for a CronJob), so one decoder serves every page that draws it. A record body is an exact `Value` tree, not a Kubernetes object: a field is kept only when it
// has the type the API gives it, so anything the object does not hold is absent here and stays absent downstream: nothing in this layer turns a missing field into 0, an empty string or a word. A list
// or a map the object does not hold is the empty one, which says the same.

/** Resource quantities by name, as the API writes them (`100m`, `64Mi`). */
export type Quantities = Readonly<Record<string, string>>;

/** A map from a name to a text: labels, a node selector. */
export type StringMap = Readonly<Record<string, string>>;

export type ContainerPort = {
  readonly name?: string;
  readonly containerPort?: number;
  readonly protocol?: string;
  readonly hostPort?: number;
  readonly hostIP?: string;
};

export type VolumeMount = {
  readonly name: string;
  readonly mountPath: string;
  readonly readOnly: boolean;
  /** The path inside the volume that is mounted instead of its root (`subPath`, or `subPathExpr`, which the container's environment fills in). */
  readonly subPath?: string;
  /** `Bidirectional` lets what the container mounts under it reach the node. */
  readonly propagation?: string;
  /** `Enabled`, `IfPossible` or `Disabled`: whether a read-only mount makes the mounts below it read-only too. */
  readonly recursiveReadOnly?: string;
};

/** Where one variable of the environment reads its value from, instead of the spec. */
export type EnvVarSource =
  | { readonly kind: 'fieldRef'; readonly fieldPath: string }
  | { readonly kind: 'resourceFieldRef'; readonly resource: string; readonly containerName?: string; readonly divisor?: string }
  | { readonly kind: 'configMapKeyRef'; readonly name: string; readonly key: string; readonly optional?: boolean }
  | { readonly kind: 'secretKeyRef'; readonly name: string; readonly key: string; readonly optional?: boolean }
  | { readonly kind: 'fileKeyRef'; readonly volumeName: string; readonly path: string; readonly key: string; readonly optional?: boolean };

/** One variable of `env`: its name and the value the spec gives it, or where it reads it from. A variable with neither is the empty one. */
export type EnvVar = {
  readonly name: string;
  readonly value?: string;
  readonly from?: EnvVarSource;
};

/** One entry of `envFrom`: every key of a ConfigMap or a Secret as a variable, each name after the prefix. */
export type EnvFromSource = {
  readonly prefix?: string;
  readonly ref: { readonly kind: 'configMap' | 'secret'; readonly name: string; readonly optional?: boolean };
};

/** What a probe or a hook does. `sleep` is a hook's alone. */
export type ProbeAction =
  | { readonly kind: 'exec'; readonly command: readonly string[] }
  | { readonly kind: 'httpGet'; readonly port?: number | string; readonly path?: string; readonly host?: string; readonly scheme?: string }
  | { readonly kind: 'tcpSocket'; readonly port?: number | string; readonly host?: string }
  | { readonly kind: 'grpc'; readonly port?: number; readonly service?: string }
  | { readonly kind: 'sleep'; readonly seconds?: number };

export type Probe = {
  /** Absent for a probe that names no handler, which the platform refuses and a template may hold. */
  readonly action?: ProbeAction;
  readonly initialDelaySeconds?: number;
  readonly periodSeconds?: number;
  readonly timeoutSeconds?: number;
  readonly successThreshold?: number;
  readonly failureThreshold?: number;
  /** What the container is given to stop when this probe fails, instead of the Pod's. */
  readonly terminationGracePeriodSeconds?: number;
};

export type Lifecycle = {
  readonly postStart?: ProbeAction;
  readonly preStop?: ProbeAction;
  readonly stopSignal?: string;
};

export type Profile = { readonly type?: string; readonly localhostProfile?: string };

/** A security context: a container's, or the Pod's, which is the default of every container of it. The fields of one are not the fields of the other (a Pod has `fsGroup`, a container has `privileged`). */
export type SecurityContext = {
  readonly privileged?: boolean;
  readonly allowPrivilegeEscalation?: boolean;
  readonly readOnlyRootFilesystem?: boolean;
  readonly procMount?: string;
  readonly capabilities?: { readonly add: readonly string[]; readonly drop: readonly string[] };
  readonly runAsUser?: number;
  readonly runAsGroup?: number;
  readonly runAsNonRoot?: boolean;
  readonly seccompProfile?: Profile;
  readonly appArmorProfile?: Profile;
  readonly seLinuxOptions?: StringMap;
  readonly windowsOptions?: { readonly hostProcess?: boolean; readonly runAsUserName?: string };
  readonly fsGroup?: number;
  readonly fsGroupChangePolicy?: string;
  readonly supplementalGroups?: readonly number[];
  readonly supplementalGroupsPolicy?: string;
  readonly sysctls?: ReadonlyArray<{ readonly name: string; readonly value?: string }>;
};

export type RestartRule = {
  readonly action?: string;
  readonly exitCodes?: { readonly operator?: string; readonly values: readonly number[] };
};

export type ResourceClaim = { readonly name: string; readonly request?: string };

/** A container of the spec: a regular one, an init container or an ephemeral (debug) one. */
export type ContainerSpec = {
  readonly name: string;
  readonly image?: string;
  readonly imagePullPolicy?: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly workingDir?: string;
  readonly stdin?: boolean;
  readonly stdinOnce?: boolean;
  readonly tty?: boolean;
  readonly terminationMessagePath?: string;
  readonly terminationMessagePolicy?: string;
  /** `Always` makes an init container a sidecar. */
  readonly restartPolicy?: string;
  readonly restartPolicyRules: readonly RestartRule[];
  /** The container a debug container works in. */
  readonly targetContainerName?: string;
  readonly ports: readonly ContainerPort[];
  readonly env: readonly EnvVar[];
  readonly envFrom: readonly EnvFromSource[];
  readonly requests: Quantities;
  readonly limits: Quantities;
  readonly claims: readonly ResourceClaim[];
  /** What a change of each resource does to the container, by resource: `NotRequired` or `RestartContainer`. */
  readonly resizePolicy: Readonly<Record<string, string>>;
  readonly mounts: readonly VolumeMount[];
  readonly devices: ReadonlyArray<{ readonly name: string; readonly devicePath: string }>;
  readonly startupProbe?: Probe;
  readonly livenessProbe?: Probe;
  readonly readinessProbe?: Probe;
  readonly lifecycle?: Lifecycle;
  readonly securityContext?: SecurityContext;
};

export type VolumeSpec = {
  readonly name: string;
  /** The key of the volume's source (`configMap`, `emptyDir`, ...): the one key that is not `name`. */
  readonly kind?: string;
  /** The source's own fields. */
  readonly source: Readonly<Record<string, unknown>>;
};

export type Requirement = { readonly key: string; readonly operator: string; readonly values: readonly string[] };

export type LabelSelector = { readonly matchLabels: StringMap; readonly matchExpressions: readonly Requirement[] };

export type NodeTerm = { readonly expressions: readonly Requirement[]; readonly fields: readonly Requirement[] };

/** What a Pod wants beside it: the Pods its selector finds, in the topology its key names. */
export type PodTerm = {
  readonly selector?: LabelSelector;
  readonly namespaces: readonly string[];
  readonly namespaceSelector?: LabelSelector;
  readonly topologyKey: string;
};

export type Weighted<T> = { readonly weight: number; readonly term: T };

export type Affinity = {
  readonly nodeRequired: readonly NodeTerm[];
  readonly nodePreferred: ReadonlyArray<Weighted<NodeTerm>>;
  readonly podRequired: readonly PodTerm[];
  readonly podPreferred: ReadonlyArray<Weighted<PodTerm>>;
  readonly antiRequired: readonly PodTerm[];
  readonly antiPreferred: ReadonlyArray<Weighted<PodTerm>>;
};

export type Toleration = {
  readonly key?: string;
  readonly operator?: string;
  readonly value?: string;
  readonly effect?: string;
  readonly seconds?: number;
};

export type SpreadConstraint = {
  readonly maxSkew?: number;
  readonly topologyKey?: string;
  readonly whenUnsatisfiable?: string;
  readonly selector?: LabelSelector;
  readonly minDomains?: number;
  readonly matchLabelKeys: readonly string[];
  readonly nodeAffinityPolicy?: string;
  readonly nodeTaintsPolicy?: string;
};

export type DnsConfig = {
  readonly nameservers: readonly string[];
  readonly searches: readonly string[];
  readonly options: ReadonlyArray<{ readonly name: string; readonly value?: string }>;
};

/** The containers a template runs and the volumes it declares, with everything else the spec says of the Pods it makes: where they may go, how they are secured, what they ask of the node, how their network and their lifetime are set. */
export type PodSpecDetail = {
  readonly serviceAccountName?: string;
  readonly automountServiceAccountToken?: boolean;
  /** Undefined when the object holds no list at all: no count of containers is then known. */
  readonly containers?: readonly ContainerSpec[];
  readonly initContainers?: readonly ContainerSpec[];
  readonly ephemeralContainers?: readonly ContainerSpec[];
  readonly volumes: readonly VolumeSpec[];
  /** The node a Pod was placed on: a template has none. */
  readonly nodeName?: string;
  readonly nodeSelector: StringMap;
  readonly affinity?: Affinity;
  readonly tolerations: readonly Toleration[];
  readonly topologySpread: readonly SpreadConstraint[];
  readonly priorityClassName?: string;
  readonly priority?: number;
  readonly preemptionPolicy?: string;
  readonly schedulerName?: string;
  /** The names of the gates that keep the scheduler from placing the Pod. */
  readonly schedulingGates: readonly string[];
  readonly runtimeClassName?: string;
  readonly hostNetwork?: boolean;
  readonly hostPID?: boolean;
  readonly hostIPC?: boolean;
  readonly hostUsers?: boolean;
  readonly shareProcessNamespace?: boolean;
  readonly securityContext?: SecurityContext;
  readonly dnsPolicy?: string;
  readonly dnsConfig?: DnsConfig;
  readonly hostAliases: ReadonlyArray<{ readonly ip: string; readonly hostnames: readonly string[] }>;
  readonly hostname?: string;
  readonly subdomain?: string;
  readonly hostnameOverride?: string;
  readonly setHostnameAsFQDN?: boolean;
  readonly enableServiceLinks?: boolean;
  readonly restartPolicy?: string;
  readonly terminationGracePeriodSeconds?: number;
  readonly activeDeadlineSeconds?: number;
  readonly osName?: string;
  /** The condition types the Pod's readiness waits for, beside its containers. */
  readonly readinessGates: readonly string[];
  readonly resourceClaims: readonly string[];
  /** What the runtime class adds to the Pod's requests. */
  readonly overhead: Quantities;
  /** What the Pod as a whole asks for and is held to, when it says so. */
  readonly resources?: { readonly requests: Quantities; readonly limits: Quantities };
  readonly imagePullSecrets: readonly string[];
};

/** A map from a name to a text: the entries whose value is a text, in the object's order. */
function stringMap(value: unknown): StringMap {
  return isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {};
}

/** The texts of a list; undefined for what is not a list. */
function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined;
}

const numberList = (value: unknown): readonly number[] | undefined => (Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === 'number') : undefined);

/** The name of each object of a list that has one: the gates, the secrets, the claims. */
function namesOf(value: unknown, field = 'name'): readonly string[] {
  return (objects(value) ?? []).flatMap((entry) => {
    const name = text(entry[field]);
    return name === undefined ? [] : [name];
  });
}

/** A port is a number or the name of a declared port. */
function portOf(value: unknown): number | string | undefined {
  return typeof value === 'number' ? value : typeof value === 'string' && value !== '' ? value : undefined;
}

function requirementsOf(value: unknown): readonly Requirement[] {
  return (objects(value) ?? []).flatMap((entry) => {
    const key = text(entry.key);
    const operator = text(entry.operator);
    return key === undefined || operator === undefined ? [] : [{ key, operator, values: stringList(entry.values) ?? [] }];
  });
}

function selectorOf(value: unknown): LabelSelector | undefined {
  return isObject(value) ? { matchLabels: stringMap(value.matchLabels), matchExpressions: requirementsOf(value.matchExpressions) } : undefined;
}

const nodeTermOf = (value: unknown): NodeTerm => ({ expressions: requirementsOf(isObject(value) ? value.matchExpressions : undefined), fields: requirementsOf(isObject(value) ? value.matchFields : undefined) });

function podTermOf(value: unknown): PodTerm {
  const term = isObject(value) ? value : {};
  return { selector: selectorOf(term.labelSelector), namespaces: stringList(term.namespaces) ?? [], namespaceSelector: selectorOf(term.namespaceSelector), topologyKey: text(term.topologyKey) ?? '' };
}

/** The entries of a list of weighted terms: a weight and the term it is the weight of, under `field`. */
function weightedOf<T>(value: unknown, field: string, read: (term: unknown) => T): ReadonlyArray<Weighted<T>> {
  return (objects(value) ?? []).flatMap((entry) => {
    const weight = count(entry.weight);
    return weight === undefined ? [] : [{ weight, term: read(entry[field]) }];
  });
}

/** The two fields every kind of affinity says its terms in: those the scheduler must meet, and those it weighs. */
const REQUIRED = 'requiredDuringSchedulingIgnoredDuringExecution';
const PREFERRED = 'preferredDuringSchedulingIgnoredDuringExecution';

function affinityOf(value: unknown): Affinity | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  const node = isObject(value.nodeAffinity) ? value.nodeAffinity : {};
  const pod = isObject(value.podAffinity) ? value.podAffinity : {};
  const anti = isObject(value.podAntiAffinity) ? value.podAntiAffinity : {};
  const required = node[REQUIRED];
  return {
    nodeRequired: (isObject(required) ? (objects(required.nodeSelectorTerms) ?? []) : []).map(nodeTermOf),
    nodePreferred: weightedOf(node[PREFERRED], 'preference', nodeTermOf),
    podRequired: (objects(pod[REQUIRED]) ?? []).map(podTermOf),
    podPreferred: weightedOf(pod[PREFERRED], 'podAffinityTerm', podTermOf),
    antiRequired: (objects(anti[REQUIRED]) ?? []).map(podTermOf),
    antiPreferred: weightedOf(anti[PREFERRED], 'podAffinityTerm', podTermOf),
  };
}

function probeActionOf(source: unknown): ProbeAction | undefined {
  if (!isObject(source)) {
    return undefined;
  }

  const { exec, httpGet, tcpSocket, grpc, sleep } = source;
  if (isObject(exec)) {
    return { kind: 'exec', command: stringList(exec.command) ?? [] };
  }

  if (isObject(httpGet)) {
    return { kind: 'httpGet', port: portOf(httpGet.port), path: text(httpGet.path), host: text(httpGet.host), scheme: text(httpGet.scheme) };
  }

  if (isObject(tcpSocket)) {
    return { kind: 'tcpSocket', port: portOf(tcpSocket.port), host: text(tcpSocket.host) };
  }

  if (isObject(grpc)) {
    return { kind: 'grpc', port: count(grpc.port), service: text(grpc.service) };
  }

  return isObject(sleep) ? { kind: 'sleep', seconds: count(sleep.seconds) } : undefined;
}

function probeOf(source: unknown): Probe | undefined {
  if (!isObject(source)) {
    return undefined;
  }

  return {
    action: probeActionOf(source),
    initialDelaySeconds: count(source.initialDelaySeconds),
    periodSeconds: count(source.periodSeconds),
    timeoutSeconds: count(source.timeoutSeconds),
    successThreshold: count(source.successThreshold),
    failureThreshold: count(source.failureThreshold),
    terminationGracePeriodSeconds: count(source.terminationGracePeriodSeconds),
  };
}

function lifecycleOf(source: unknown): Lifecycle | undefined {
  return isObject(source) ? { postStart: probeActionOf(source.postStart), preStop: probeActionOf(source.preStop), stopSignal: text(source.stopSignal) } : undefined;
}

function profileOf(source: unknown): Profile | undefined {
  return isObject(source) ? { type: text(source.type), localhostProfile: text(source.localhostProfile) } : undefined;
}

function securityContextOf(source: unknown): SecurityContext | undefined {
  if (!isObject(source)) {
    return undefined;
  }

  const { capabilities, windowsOptions } = source;
  return {
    privileged: flag(source.privileged),
    allowPrivilegeEscalation: flag(source.allowPrivilegeEscalation),
    readOnlyRootFilesystem: flag(source.readOnlyRootFilesystem),
    procMount: text(source.procMount),
    capabilities: isObject(capabilities) ? { add: stringList(capabilities.add) ?? [], drop: stringList(capabilities.drop) ?? [] } : undefined,
    runAsUser: count(source.runAsUser),
    runAsGroup: count(source.runAsGroup),
    runAsNonRoot: flag(source.runAsNonRoot),
    seccompProfile: profileOf(source.seccompProfile),
    appArmorProfile: profileOf(source.appArmorProfile),
    seLinuxOptions: isObject(source.seLinuxOptions) ? stringMap(source.seLinuxOptions) : undefined,
    windowsOptions: isObject(windowsOptions) ? { hostProcess: flag(windowsOptions.hostProcess), runAsUserName: text(windowsOptions.runAsUserName) } : undefined,
    fsGroup: count(source.fsGroup),
    fsGroupChangePolicy: text(source.fsGroupChangePolicy),
    supplementalGroups: numberList(source.supplementalGroups),
    supplementalGroupsPolicy: text(source.supplementalGroupsPolicy),
    sysctls: objects(source.sysctls)?.flatMap((entry) => {
      const name = text(entry.name);
      return name === undefined ? [] : [{ name, value: text(entry.value) }];
    }),
  };
}

function envSourceOf(value: unknown): EnvVarSource | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  const { fieldRef, resourceFieldRef, configMapKeyRef, secretKeyRef, fileKeyRef } = value;
  if (isObject(fieldRef)) {
    const fieldPath = text(fieldRef.fieldPath);
    return fieldPath === undefined ? undefined : { kind: 'fieldRef', fieldPath };
  }

  if (isObject(resourceFieldRef)) {
    const resource = text(resourceFieldRef.resource);
    return resource === undefined ? undefined : { kind: 'resourceFieldRef', resource, containerName: text(resourceFieldRef.containerName), divisor: text(resourceFieldRef.divisor) };
  }

  for (const [kind, reference] of [['configMapKeyRef', configMapKeyRef], ['secretKeyRef', secretKeyRef]] as const) {
    if (isObject(reference)) {
      const name = text(reference.name);
      const key = text(reference.key);
      return name === undefined || key === undefined ? undefined : { kind, name, key, optional: flag(reference.optional) };
    }
  }

  if (isObject(fileKeyRef)) {
    const volumeName = text(fileKeyRef.volumeName);
    const path = text(fileKeyRef.path);
    const key = text(fileKeyRef.key);
    return volumeName === undefined || path === undefined || key === undefined ? undefined : { kind: 'fileKeyRef', volumeName, path, key, optional: flag(fileKeyRef.optional) };
  }

  return undefined;
}

function envOf(value: unknown): readonly EnvVar[] {
  return (objects(value) ?? []).flatMap((entry) => {
    const name = text(entry.name);
    return name === undefined || name === '' ? [] : [{ name, value: text(entry.value), from: envSourceOf(entry.valueFrom) }];
  });
}

function envFromOf(value: unknown): readonly EnvFromSource[] {
  return (objects(value) ?? []).flatMap((entry): EnvFromSource[] => {
    const prefix = text(entry.prefix);
    for (const [kind, reference] of [['configMap', entry.configMapRef], ['secret', entry.secretRef]] as const) {
      if (isObject(reference)) {
        const name = text(reference.name);
        return name === undefined ? [] : [{ prefix, ref: { kind, name, optional: flag(reference.optional) } }];
      }
    }

    return [];
  });
}

function resizePolicyOf(value: unknown): Readonly<Record<string, string>> {
  return Object.fromEntries(
    (objects(value) ?? []).flatMap((entry): Array<[string, string]> => {
      const resource = text(entry.resourceName);
      const policy = text(entry.restartPolicy);
      return resource === undefined || policy === undefined ? [] : [[resource, policy]];
    }),
  );
}

function containerSpec(source: Json): ContainerSpec {
  const resources = isObject(source.resources) ? source.resources : {};
  return {
    name: text(source.name) ?? '',
    image: text(source.image),
    imagePullPolicy: text(source.imagePullPolicy),
    command: stringList(source.command),
    args: stringList(source.args),
    workingDir: text(source.workingDir),
    stdin: flag(source.stdin),
    stdinOnce: flag(source.stdinOnce),
    tty: flag(source.tty),
    terminationMessagePath: text(source.terminationMessagePath),
    terminationMessagePolicy: text(source.terminationMessagePolicy),
    restartPolicy: text(source.restartPolicy),
    restartPolicyRules: (objects(source.restartPolicyRules) ?? []).map((rule) => ({
      action: text(rule.action),
      exitCodes: isObject(rule.exitCodes) ? { operator: text(rule.exitCodes.operator), values: numberList(rule.exitCodes.values) ?? [] } : undefined,
    })),
    targetContainerName: text(source.targetContainerName),
    ports: (objects(source.ports) ?? []).map((port) => ({
      name: text(port.name),
      containerPort: count(port.containerPort),
      protocol: text(port.protocol),
      hostPort: count(port.hostPort),
      hostIP: text(port.hostIP),
    })),
    env: envOf(source.env),
    envFrom: envFromOf(source.envFrom),
    requests: stringMap(resources.requests),
    limits: stringMap(resources.limits),
    claims: (objects(resources.claims) ?? []).flatMap((claim): ResourceClaim[] => {
      const name = text(claim.name);
      return name === undefined ? [] : [{ name, request: text(claim.request) }];
    }),
    resizePolicy: resizePolicyOf(source.resizePolicy),
    mounts: (objects(source.volumeMounts) ?? []).map((mount) => ({
      name: text(mount.name) ?? '',
      mountPath: text(mount.mountPath) ?? '',
      readOnly: mount.readOnly === true,
      subPath: text(mount.subPath) ?? text(mount.subPathExpr),
      propagation: text(mount.mountPropagation),
      recursiveReadOnly: text(mount.recursiveReadOnly),
    })),
    devices: (objects(source.volumeDevices) ?? []).flatMap((device) => {
      const name = text(device.name);
      const devicePath = text(device.devicePath);
      return name === undefined || devicePath === undefined ? [] : [{ name, devicePath }];
    }),
    startupProbe: probeOf(source.startupProbe),
    livenessProbe: probeOf(source.livenessProbe),
    readinessProbe: probeOf(source.readinessProbe),
    lifecycle: lifecycleOf(source.lifecycle),
    securityContext: securityContextOf(source.securityContext),
  };
}

function volumeSpec(source: Json): VolumeSpec {
  const kind = Object.keys(source).find((key) => key !== 'name');
  const body = kind === undefined ? undefined : source[kind];
  return { name: text(source.name) ?? '', kind, source: isObject(body) ? body : {} };
}

function dnsConfigOf(value: unknown): DnsConfig | undefined {
  return isObject(value)
    ? {
      nameservers: stringList(value.nameservers) ?? [],
      searches: stringList(value.searches) ?? [],
      options: (objects(value.options) ?? []).flatMap((option) => {
        const name = text(option.name);
        return name === undefined ? [] : [{ name, value: text(option.value) }];
      }),
    }
    : undefined;
}

/** What a template says of the Pods it makes: the `spec` of a Pod, or `spec.template.spec` of a workload. An object that is not one gives an empty template, never an error. */
export function podSpecOf(value: unknown): PodSpecDetail {
  const specification = isObject(value) ? value : {};
  return {
    serviceAccountName: text(specification.serviceAccountName),
    automountServiceAccountToken: flag(specification.automountServiceAccountToken),
    containers: objects(specification.containers)?.map(containerSpec),
    initContainers: objects(specification.initContainers)?.map(containerSpec),
    ephemeralContainers: objects(specification.ephemeralContainers)?.map(containerSpec),
    volumes: (objects(specification.volumes) ?? []).map(volumeSpec),
    nodeName: text(specification.nodeName),
    nodeSelector: stringMap(specification.nodeSelector),
    affinity: affinityOf(specification.affinity),
    tolerations: (objects(specification.tolerations) ?? []).map((toleration) => ({
      key: text(toleration.key),
      operator: text(toleration.operator),
      value: text(toleration.value),
      effect: text(toleration.effect),
      seconds: count(toleration.tolerationSeconds),
    })),
    topologySpread: (objects(specification.topologySpreadConstraints) ?? []).map((constraint) => ({
      maxSkew: count(constraint.maxSkew),
      topologyKey: text(constraint.topologyKey),
      whenUnsatisfiable: text(constraint.whenUnsatisfiable),
      selector: selectorOf(constraint.labelSelector),
      minDomains: count(constraint.minDomains),
      matchLabelKeys: stringList(constraint.matchLabelKeys) ?? [],
      nodeAffinityPolicy: text(constraint.nodeAffinityPolicy),
      nodeTaintsPolicy: text(constraint.nodeTaintsPolicy),
    })),
    priorityClassName: text(specification.priorityClassName),
    priority: count(specification.priority),
    preemptionPolicy: text(specification.preemptionPolicy),
    schedulerName: text(specification.schedulerName),
    schedulingGates: namesOf(specification.schedulingGates),
    runtimeClassName: text(specification.runtimeClassName),
    hostNetwork: flag(specification.hostNetwork),
    hostPID: flag(specification.hostPID),
    hostIPC: flag(specification.hostIPC),
    hostUsers: flag(specification.hostUsers),
    shareProcessNamespace: flag(specification.shareProcessNamespace),
    securityContext: securityContextOf(specification.securityContext),
    dnsPolicy: text(specification.dnsPolicy),
    dnsConfig: dnsConfigOf(specification.dnsConfig),
    hostAliases: (objects(specification.hostAliases) ?? []).flatMap((alias) => {
      const ip = text(alias.ip);
      return ip === undefined ? [] : [{ ip, hostnames: stringList(alias.hostnames) ?? [] }];
    }),
    hostname: text(specification.hostname),
    subdomain: text(specification.subdomain),
    hostnameOverride: text(specification.hostnameOverride),
    setHostnameAsFQDN: flag(specification.setHostnameAsFQDN),
    enableServiceLinks: flag(specification.enableServiceLinks),
    restartPolicy: text(specification.restartPolicy),
    terminationGracePeriodSeconds: count(specification.terminationGracePeriodSeconds),
    activeDeadlineSeconds: count(specification.activeDeadlineSeconds),
    osName: isObject(specification.os) ? text(specification.os.name) : undefined,
    readinessGates: namesOf(specification.readinessGates, 'conditionType'),
    resourceClaims: namesOf(specification.resourceClaims),
    overhead: stringMap(specification.overhead),
    resources: isObject(specification.resources) ? { requests: stringMap(specification.resources.requests), limits: stringMap(specification.resources.limits) } : undefined,
    imagePullSecrets: namesOf(specification.imagePullSecrets),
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
