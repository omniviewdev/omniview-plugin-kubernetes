import type { StatusSummaryItem } from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';

import { createdAt } from '../../kinds/fields';
import { podIP, podNode, podReady, podRestarts } from '../../kinds/pods/fields';
import { podStatusWord } from '../../kinds/pods/status';
import { stateRole, type KindStatus, type StateRole } from '../../kinds/status';
import { containerRowOf, type ContainerKind, type ContainerRow, type ContainerState } from '../../podspec/containers';
import type { ContainerSpec } from '../../podspec/object';
import { volumesModel, type VolumesModel } from '../../podspec/volumes';
import type { ContainerStateDetail, ContainerStatusDetail, PodCondition, PodDetail } from '../data/object';

// What the Overview of a Pod says, as plain data (K59 of the design, as the mock's `OVERVIEW.Pod` builds it: MOCK k8s-resource-definitions.js:1380-1500, 1596-1850): the
// header's words, the one-line summary, the Details rows, and the rows of each table and set of tags. Pure and time-free (an age is the view's: it keeps itself current),
// so a Pod maps to the same value in a test, in a browser and in a different year. Every section is absent when it has nothing to say: an empty list, never a placeholder.
// `view.tsx` turns this into the host's `DetailView`; the golden tests hold this module to the objects a real cluster served.

/** `2026-11-17 02:08 UTC`: the instant, to the minute, in UTC (the mock's `stampOf`). Undefined for text that is not a time. */
export function utcStamp(iso: string | undefined): string | undefined {
  const time = Date.parse(iso ?? '');
  return Number.isFinite(time) ? `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC` : undefined;
}

const counted = (value: number, word: string): string => `${value.toLocaleString('en-US')} ${word}${value === 1 ? '' : 's'}`;

/** One name and value of the Details card. */
export type DetailRow = {
  readonly id: string;
  readonly label: string;
  readonly text: string;
  /** An address or an identifier: the code face. */
  readonly mono: boolean;
};

/** The part category the backend gives each kind of container: a container's visual key is the Pod's with `#<category>/<name>`. */
export const PART_CATEGORY: Readonly<Record<ContainerKind, 'container' | 'initContainer' | 'ephemeralContainer'>> = { regular: 'container', init: 'initContainer', ephemeral: 'ephemeralContainer' };

export type ConditionRow = {
  readonly key: string;
  readonly type: string;
  readonly role: StateRole;
  readonly status: string;
  readonly reason: string | undefined;
  /** What the condition says in words: the tip of its type and its reason. */
  readonly message: string | undefined;
  /** Epoch milliseconds. */
  readonly changedAt: number | undefined;
};

export type TagModel = {
  readonly key: string;
  /** Undefined for a protected annotation: its value is never in the data. */
  readonly value: string | undefined;
  readonly protected: boolean;
};

export type PodOverview = {
  readonly header: {
    readonly name: string;
    readonly namespace: string;
    readonly state: KindStatus | undefined;
    readonly node: string | undefined;
    /** Epoch milliseconds. */
    readonly createdAt: number | undefined;
  };
  readonly summary: readonly StatusSummaryItem[];
  readonly details: readonly DetailRow[];
  readonly containers: readonly ContainerRow[];
  readonly initContainers: readonly ContainerRow[];
  readonly debugContainers: readonly ContainerRow[];
  readonly volumes: VolumesModel;
  readonly conditions: readonly ConditionRow[];
  readonly labels: readonly TagModel[];
  readonly annotations: readonly TagModel[];
};

// --- the summary ------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The one line that leads the first screen (design 12 FS1): "2/2 ready · 0 restarts". The state is the header's chip, so the line does not say it twice (the mock drops the
 * status item that equals the chip). The restarts are left out when no container has reported a status yet: a Pod that was never scheduled has none, which is not zero.
 */
function summaryOf(pod: PodDetail): readonly StatusSummaryItem[] {
  const ready = podReady(pod);
  const restarts = podRestarts(pod);
  return [
    ...(ready === undefined ? [] : [{ value: `${ready.ready}/${ready.total}`, label: 'ready' }]),
    ...(restarts === undefined ? [] : [{ text: counted(restarts, 'restart') }]),
  ];
}

// --- the Details card -------------------------------------------------------------------------------------------------------------------------------------------------

/** Where a Pod was scheduled to start, in the mock's words: a fact only when it says more than the age in the header (a Pod starts a moment after it is created). */
const STARTED_AFTER_MS = 60_000;

/** The controller that owns the Pod, as "ReplicaSet cart-api-86bf766589". Plain text: the page of that kind does not exist in this plugin yet. */
function controllerText(pod: PodDetail): string | undefined {
  const owner = pod.metadata.ownerReferences.find((reference) => reference.controller === true);
  return owner === undefined ? undefined : ([owner.kind, owner.name].filter((part) => part !== undefined && part !== '').join(' ') || undefined);
}

function detailsOf(pod: PodDetail): readonly DetailRow[] {
  const addresses = (pod.status.podIPs ?? []).flatMap((address) => (address.ip === undefined || address.ip === '' ? [] : [address.ip]));
  const created = createdAt(pod);
  const started = Date.parse(pod.status.startTime ?? '');
  const rows: ReadonlyArray<DetailRow | undefined> = [
    detail('node', 'Node', podNode(pod)),
    addresses.length > 1 ? detail('podIP', 'Pod IPs', addresses.join(', '), true) : detail('podIP', 'Pod IP', podIP(pod), true),
    detail('hostIP', 'Host IP', pod.status.hostIP, true),
    detail('qos', 'QoS class', pod.status.qosClass),
    detail('serviceAccount', 'Service account', pod.spec.serviceAccountName),
    detail('controller', 'Controller', controllerText(pod)),
    detail('created', 'Created', utcStamp(pod.metadata.creationTimestamp)),
    Number.isFinite(started) && (created === undefined || started - created >= STARTED_AFTER_MS) ? detail('started', 'Started', utcStamp(pod.status.startTime)) : undefined,
  ];
  return rows.filter((row): row is DetailRow => row !== undefined);
}

function detail(id: string, label: string, text: string | undefined, mono = false): DetailRow | undefined {
  return text === undefined || text === '' ? undefined : { id, label, text, mono };
}

// --- the containers ---------------------------------------------------------------------------------------------------------------------------------------------------

/** The state a container is in now, in the words of its reason (`CrashLoopBackOff`, `Completed`, `OOMKilled`), with the message or the exit code as its tip: the word the Containers table says, and the commands that list the containers say it too. */
export function containerStateOf(state: ContainerStateDetail | undefined, phase: string | undefined): ContainerState | undefined {
  if (state?.running !== undefined) {
    const at = utcStamp(state.running.startedAt);
    return { word: 'Running', role: 'running', tip: at === undefined ? undefined : `Started ${at}` };
  }

  if (state?.waiting !== undefined) {
    const reason = state.waiting.reason === undefined || state.waiting.reason === '' ? 'Waiting' : state.waiting.reason;
    return { word: reason, role: stateRole(reason) ?? 'progress', tip: state.waiting.message === '' ? undefined : state.waiting.message };
  }

  if (state?.terminated !== undefined) {
    const { terminated } = state;
    const reason = terminated.reason === undefined || terminated.reason === '' ? 'Terminated' : terminated.reason;
    const message = terminated.message === undefined || terminated.message === '' ? '' : `. ${terminated.message}`;
    return {
      word: reason,
      role: stateRole(reason) ?? (terminated.exitCode === 0 ? 'healthy' : 'error'),
      tip: `Exit code ${terminated.exitCode === undefined ? '?' : terminated.exitCode}${message}`,
    };
  }

  return phase === 'Pending' ? { word: 'Pending', role: 'progress', tip: undefined } : undefined;
}

/** A restart count says why when it can: "3 · OOMKilled". The exit code and the time are in the tip. */
export function restartsOf(status: ContainerStatusDetail | undefined): ContainerRow['restarts'] {
  const restarts = status?.restartCount;
  if (status === undefined || restarts === undefined) {
    return undefined;
  }

  const last = status.lastState?.terminated;
  const reason = restarts > 0 && last?.reason !== undefined && last.reason !== '' ? last.reason : undefined;
  const finished = utcStamp(last?.finishedAt);
  return {
    text: reason === undefined ? restarts.toLocaleString('en-US') : `${restarts.toLocaleString('en-US')} · ${reason}`,
    tip: last !== undefined && restarts > 0 ? `Last exit code ${last.exitCode === undefined ? '?' : last.exitCode}${finished === undefined ? '' : ` at ${finished}`}` : undefined,
  };
}

const KIND_FIELDS = {
  regular: ['containers', 'containerStatuses'],
  init: ['initContainers', 'initContainerStatuses'],
  ephemeral: ['ephemeralContainers', 'ephemeralContainerStatuses'],
} as const;

/** The containers of one kind in the spec's order, each with the status of the same name: a container the spec lists and the status does not know has none. */
export function containersOf(pod: PodDetail, kind: ContainerKind): ReadonlyArray<{ readonly spec: ContainerSpec; readonly status: ContainerStatusDetail | undefined }> {
  const [specs, statuses] = KIND_FIELDS[kind];
  return (pod.spec[specs] ?? []).map((spec) => ({ spec, status: pod.status[statuses]?.find((candidate) => candidate.name === spec.name) }));
}

function containerRows(kind: ContainerKind, pod: PodDetail, addressKey: string | undefined): readonly ContainerRow[] {
  return containersOf(pod, kind).map(({ spec, status }) => ({
    ...containerRowOf(spec, kind),
    ...(addressKey === undefined ? {} : { visual: resourceVisualKey(addressKey, [PART_CATEGORY[kind], spec.name]) }),
    state: containerStateOf(status?.state, pod.status.phase),
    ready: kind === 'regular' && status?.ready !== undefined ? status.ready : undefined,
    restarts: restartsOf(status),
  }));
}

// --- the conditions ---------------------------------------------------------------------------------------------------------------------------------------------------

/** A condition whose `True` is a problem: pressure, a failure, an unavailable network. */
const ADVERSE = /^(?:.*Pressure|NetworkUnavailable|ReplicaFailure|Failed|Failure|Degraded|Dangling|Stalled|Throttled)$/;

/** The role a condition is drawn with (the mock's `conditionRole`): `True` is healthy unless the type is an adverse one; a bad one of a type that names readiness is an error, any other bad one needs attention. */
function conditionRole(type: string, status: string | undefined): StateRole {
  const good = status === 'True' ? !ADVERSE.test(type) : status === 'False' ? ADVERSE.test(type) : undefined;
  if (good === undefined) {
    return 'attention';
  }

  return good ? 'healthy' : /^(?:Ready|Available|ContainersReady|Established|Healthy|Complete|Failed|ReplicaFailure|Degraded)$/.test(type) ? 'error' : 'attention';
}

function conditionRows(conditions: readonly PodCondition[] | undefined): readonly ConditionRow[] {
  return (conditions ?? []).map((condition, index) => {
    const type = condition.type ?? '';
    const changed = Date.parse(condition.lastTransitionTime ?? '');
    return {
      key: `${type}:${index}`,
      type,
      role: conditionRole(type, condition.status),
      status: condition.status ?? 'Unknown',
      reason: condition.reason === undefined || condition.reason === '' ? undefined : condition.reason,
      message: condition.message === undefined || condition.message === '' ? undefined : condition.message,
      changedAt: Number.isFinite(changed) ? changed : undefined,
    };
  });
}

// --- labels and annotations -------------------------------------------------------------------------------------------------------------------------------------------

/**
 * A value that can hold a credential is protected: the last applied configuration of any object, and a key that names a secret, a token, a password or a passphrase, a credential or a key (K19.2, K59). The words of a key are separated by a hyphen, an underscore,
 * a dot or nothing (`api-key`, `api_key`, `api.key`, `apikey`), so each spelling is protected, and a key is one of an API, a private one, an access one, an encryption one, a signing one, a token's (`jwt`), an ssh one or a master one. A bare `pass` or `pwd` is a
 * word of a key between separators or at an end of it (`db_pass`, `mysql_pwd`, never `compass` or `oldpwd`), a key that ends in `auth config` holds the credentials of a registry, and a slash is a separator (the key is a prefix and a name): the rule of
 * `kinds/detail/metadata.ts`, which `metadata.test.ts` holds this one to.
 */
const PROTECTED_ANNOTATION = /^kubectl\.kubernetes\.io\/last-applied-configuration$|secret|token|pass(?:word|wd|phrase)|(?:^|[-_./])(?:pass|pwd)(?:$|[-_./])|credential|(?:api|private|access|encryption|signing|jwt|ssh|master)[-_.]?key|(?:^|[-_./])auth[-_.]?config$/i;

/** Annotations the cluster keeps for itself: bookkeeping of controllers, the last applied configuration. They sort last, so a short list shows everything and a long one reaches them behind "Show all". */
const NOISY_ANNOTATION: readonly RegExp[] = [
  /^kubectl\.kubernetes\.io\/last-applied-configuration$/,
  /^deployment\.kubernetes\.io\/(?:desired-replicas|max-replicas)$/,
  /^(?:volume|volumes|pv)\.(?:beta\.)?kubernetes\.io\//,
  /^(?:node\.)?alpha\.kubernetes\.io\//,
  /^csi\.volume\.kubernetes\.io\//,
  /^endpoints\.kubernetes\.io\//,
  /^control-plane\.alpha\.kubernetes\.io\//,
  /^kubernetes\.io\/(?:config\.|limit-ranger|psp|created-by)/,
  /^autoscaling\.alpha\.kubernetes\.io\//,
  /^batch\.kubernetes\.io\/cronjob-scheduled-timestamp$/,
  /^(?:k8s\.v1\.cni\.cncf\.io|cni\.projectcalico\.org)\//,
  /^rbac\.authorization\.kubernetes\.io\/autoupdate$/,
];

/** Labels the cluster or the cloud keeps for itself (the deprecated beta and failure-domain keys, image and launch template ids on a Node). */
const NOISY_LABEL: readonly RegExp[] = [/^(?:failure-domain\.)?beta\.kubernetes\.io\//, /^eks\.amazonaws\.com\/(?:nodegroup-image|sourceLaunchTemplateId)$/, /^k8s\.io\/cloud-provider-aws$/, /^topology\.(?:k8s\.aws\/zone-id|ebs\.csi\.aws\.com\/zone)$/];

/** Keys in the order a person reads them: ordinary ones alphabetically, the cluster's own last. */
function sorted<T extends { readonly key: string }>(items: readonly T[], noisy: readonly RegExp[]): readonly T[] {
  const rank = (item: T): number => (noisy.some((pattern) => pattern.test(item.key)) ? 1 : 0);
  return [...items].sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key, 'en'));
}

function labelModels(labels: Readonly<Record<string, string>>): readonly TagModel[] {
  return sorted(Object.entries(labels).map(([key, value]) => ({ key, value, protected: false })), NOISY_LABEL);
}

/** Annotations are shown with plain values; one that can hold a credential is protected, and its value is not in the data at all. */
function annotationModels(annotations: Readonly<Record<string, string>>): readonly TagModel[] {
  return sorted(
    Object.entries(annotations).map(([key, value]): TagModel => (PROTECTED_ANNOTATION.test(key) ? { key, value: undefined, protected: true } : { key, value, protected: false })),
    NOISY_ANNOTATION,
  );
}

// --- the whole Overview -----------------------------------------------------------------------------------------------------------------------------------------------

/** The Overview of a Pod. `addressKey` is the Pod's address key, once the page has read it: the containers' visuals are keyed by it. */
export function podOverview(pod: PodDetail, addressKey?: string): PodOverview {
  const word = podStatusWord(pod);
  return {
    header: {
      name: pod.metadata.name ?? '',
      namespace: pod.metadata.namespace ?? '',
      state: word === undefined ? undefined : { word, role: stateRole(word) },
      node: podNode(pod),
      createdAt: createdAt(pod),
    },
    summary: summaryOf(pod),
    details: detailsOf(pod),
    containers: containerRows('regular', pod, addressKey),
    initContainers: containerRows('init', pod, addressKey),
    debugContainers: containerRows('ephemeral', pod, addressKey),
    volumes: volumesModel(pod.spec, pod.metadata.namespace),
    conditions: conditionRows(pod.status.conditions),
    labels: labelModels(pod.metadata.labels),
    annotations: annotationModels(pod.metadata.annotations),
  };
}
