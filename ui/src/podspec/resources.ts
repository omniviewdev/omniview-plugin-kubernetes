import type { ContainerKind } from './containers';
import { perSpec } from './memo';
import type { ContainerSpec, PodSpecDetail } from './object';
import { bytesText, quantityOf } from './quantity';
import { specOf, type PodSpecSubject } from './subject';

// What the containers of a Pod ask for and are held to, as amounts on a scale: the QoS class the kubelet gives the Pod, a container's request and limit for each resource, the one scale a resource is drawn on across the containers, and
// what the Pod as a whole holds while it runs. Pure and time-free; the amounts are numbers of cores and of bytes, and the words of them are `quantityText`'s.

export type Qos = 'Guaranteed' | 'Burstable' | 'BestEffort';

export type ResourceUnit = 'cores' | 'bytes' | 'count';

/** The unit a resource is counted in: cores for the processor, bytes for memory and storage and huge pages, a count for what a device plugin names. */
export const unitOf = (key: string): ResourceUnit => (key === 'cpu' ? 'cores' : key === 'memory' || key === 'ephemeral-storage' || key.startsWith('hugepages-') ? 'bytes' : 'count');

const LABELS: Readonly<Record<string, string>> = { cpu: 'CPU', memory: 'Memory', 'ephemeral-storage': 'Storage' };

/** What a resource is called where it is drawn: the platform's name for one that has no word of its own here. */
export const labelOf = (key: string): string => LABELS[key] ?? key;

/** Processor first, then memory, then storage, then huge pages, then what a device plugin names, each by name. */
function rankOf(key: string): number {
  return key === 'cpu' ? 0 : key === 'memory' ? 1 : key === 'ephemeral-storage' ? 2 : key.startsWith('hugepages-') ? 3 : 4;
}

const byRank = (a: string, b: string): number => rankOf(a) - rankOf(b) || a.localeCompare(b, 'en');

const fixed = (value: number, digits = 2): string => String(Number(value.toFixed(digits)));

/** An amount in the words of its unit: `250 mCPU`, `1.5 cores`, `512 MiB`, `2`. */
export function quantityText(unit: ResourceUnit, value: number): string {
  if (unit === 'cores') {
    return value < 1 ? `${String(Math.round(value * 1000))} mCPU` : `${fixed(value)} ${value === 1 ? 'core' : 'cores'}`;
  }

  return unit === 'bytes' ? (bytesText(value) ?? String(value)) : fixed(value);
}

// --- a container ------------------------------------------------------------------------------------------------------------------------------------------------------

/** One resource of one container. */
export type ContainerResource = {
  /** The name the platform gives it: `cpu`, `memory`, `ephemeral-storage`, `hugepages-2Mi`, `nvidia.com/gpu`. */
  readonly key: string;
  readonly label: string;
  readonly unit: ResourceUnit;
  /** What the container asks for: its request, or its limit when it states none, which is what the API server gives a Pod. */
  readonly request: number;
  /** Absent when the container is held to nothing: the amount is open. */
  readonly limit: number | undefined;
  /** The request is the limit's, because the spec states none. */
  readonly defaulted: boolean;
  /** A change of the resource restarts the container (its resize policy). */
  readonly restart: boolean;
  /** `request / limit`, a dash for a limit it has not. */
  readonly valueText: string;
};

/** The resources a container states with an amount, in the order they are drawn. A resource whose amounts are not quantities is not one. */
export function resourcesOf(container: ContainerSpec): readonly ContainerResource[] {
  const keys = new Set([...Object.keys(container.requests), ...Object.keys(container.limits)]);
  return [...keys].sort(byRank).flatMap((key): ContainerResource[] => {
    const stated = quantityOf(container.requests[key]);
    const limit = quantityOf(container.limits[key]);
    const request = stated ?? limit;
    if (request === undefined) {
      return [];
    }

    const unit = unitOf(key);
    return [
      {
        key,
        label: labelOf(key),
        unit,
        request,
        limit,
        defaulted: stated === undefined,
        restart: container.resizePolicy[key] === 'RestartContainer',
        valueText: `${quantityText(unit, request)} / ${limit === undefined ? '\u2014' : quantityText(unit, limit)}`,
      },
    ];
  });
}

/** Every container of the spec in the order of the Pod: the init containers, the containers, the debug containers. */
function everyContainer(spec: PodSpecDetail): ReadonlyArray<{ readonly container: ContainerSpec; readonly kind: ContainerKind }> {
  return [
    ...(spec.initContainers ?? []).map((container) => ({ container, kind: 'init' as const })),
    ...(spec.containers ?? []).map((container) => ({ container, kind: 'regular' as const })),
    ...(spec.ephemeralContainers ?? []).map((container) => ({ container, kind: 'ephemeral' as const })),
  ];
}

function scalesOfSpec(spec: PodSpecDetail): ReadonlyMap<string, number> {
  const scales = new Map<string, number>();
  for (const { container } of everyContainer(spec)) {
    for (const resource of resourcesOf(container)) {
      const greatest = Math.max(resource.request, resource.limit ?? 0);
      if (greatest > (scales.get(resource.key) ?? 0)) {
        scales.set(resource.key, greatest);
      }
    }
  }

  return scales;
}

/** The greatest amount of each resource, request or limit, among all the containers: the value of a full track, so that the bars of two containers compare. A resource no container states above zero has no scale. Worked out once for a spec. */
export const scalesOf = perSpec(scalesOfSpec);

// --- the QoS class ----------------------------------------------------------------------------------------------------------------------------------------------------

/** The two resources the QoS class is of. */
const QOS_RESOURCES = ['cpu', 'memory'] as const;

/** An amount in whole units, so that sums and comparisons are exact: milli-cores for a processor, bytes for memory. */
const wholeOf = (key: string, text: string | undefined): number => {
  const value = quantityOf(text);
  return value === undefined ? 0 : key === 'cpu' ? Math.round(value * 1000) : value;
};

type Amounts = Map<string, number>;

const add = (amounts: Amounts, key: string, value: number) => {
  amounts.set(key, (amounts.get(key) ?? 0) + value);
};

/**
 * The QoS class the kubelet gives a Pod of this spec (its `ComputePodQOS`): from the Pod's own resources when it states them, else from its init containers and its containers (a debug container asks for nothing). Only the
 * processor and the memory count. A request that is not stated is the limit, as the API server defaults it, so a template says what its Pods will be.
 */
export function qosOf(spec: PodSpecDetail): Qos {
  const requests: Amounts = new Map();
  const limits: Amounts = new Map();
  let guaranteed = true;
  const { resources: pod } = spec;
  if (pod !== undefined) {
    const found = new Set<string>();
    for (const key of QOS_RESOURCES) {
      const limit = wholeOf(key, pod.limits[key]);
      const request = pod.requests[key] === undefined ? limit : wholeOf(key, pod.requests[key]);
      if (request > 0) add(requests, key, request);
      if (limit > 0) {
        found.add(key);
        add(limits, key, limit);
      }
    }

    if (Object.keys(pod.limits).length > 0 && found.size < QOS_RESOURCES.length) {
      guaranteed = false;
    }
  } else {
    for (const { container } of everyContainer(spec).filter(({ kind }) => kind !== 'ephemeral')) {
      const found = new Set<string>();
      for (const key of QOS_RESOURCES) {
        const limit = wholeOf(key, container.limits[key]);
        const request = container.requests[key] === undefined ? limit : wholeOf(key, container.requests[key]);
        if (request > 0) add(requests, key, request);
        if (limit > 0) {
          found.add(key);
          add(limits, key, limit);
        }
      }

      if (found.size < QOS_RESOURCES.length) {
        guaranteed = false;
      }
    }
  }

  if (requests.size === 0 && limits.size === 0) {
    return 'BestEffort';
  }

  if (guaranteed) {
    for (const [key, request] of requests) {
      if (limits.get(key) !== request) {
        guaranteed = false;
      }
    }
  }

  return guaranteed && requests.size === limits.size ? 'Guaranteed' : 'Burstable';
}

function classOf(word: string | undefined): Qos | undefined {
  return word === 'Guaranteed' || word === 'Burstable' || word === 'BestEffort' ? word : undefined;
}

/** The class of a Pod as its status says it, else as the kubelet derives it from the spec: and which, for a person who asks. */
export function qosOfSubject(subject: PodSpecSubject): { readonly qos: Qos; readonly derived: boolean } {
  const said = classOf(subject.mode === 'pod' ? subject.pod.status.qosClass : undefined);
  return said === undefined ? { qos: qosOf(specOf(subject)), derived: true } : { qos: said, derived: false };
}

// --- the Pod -----------------------------------------------------------------------------------------------------------------------------------------------------------

export type BudgetPart = {
  readonly container: string;
  readonly kind: ContainerKind;
  readonly value: number;
  /** The request is the limit's: the amount is derived, not stated. */
  readonly hatch: boolean;
};

/** What the Pod holds of one resource while it runs. */
export type Budget = {
  readonly key: string;
  readonly label: string;
  readonly unit: ResourceUnit;
  /** The request of each container that keeps running: the sidecars first, then the containers, in the order of the spec. */
  readonly parts: readonly BudgetPart[];
  /** What the Pod's runtime class adds. */
  readonly overhead: number | undefined;
  /** What the Pod asks of the node: the greater of what the containers that keep running come to and the init peak, and the overhead; or the request the Pod states for itself. */
  readonly total: number;
  /** The limit the kubelet sets on the Pod's cgroup: the greater of the sum of the limits of the containers that keep running and the peak of the limits of the init containers, when every container and every init container has one. Absent when one has none: the Pod is held to nothing. */
  readonly limits: number | undefined;
  /** An init container with the sidecars started before it, when that is above what the containers that keep running come to. */
  readonly initPeak: number | undefined;
  readonly podRequest: number | undefined;
  readonly podLimit: number | undefined;
  /** `total / limit`, the limit being the one the Pod states for itself, else `limits`. */
  readonly valueText: string;
};

/** Whole units back to the amount: milli-cores to cores. */
const amountOf = (key: string, whole: number): number => (key === 'cpu' ? whole / 1000 : whole);

function budgetOfSpec(spec: PodSpecDetail): readonly Budget[] {
  const containers = everyContainer(spec).filter(({ kind }) => kind !== 'ephemeral');
  const keys = new Set<string>([...containers.flatMap(({ container }) => resourcesOf(container).map((resource) => resource.key)), ...Object.keys(spec.overhead), ...Object.keys(spec.resources?.requests ?? {}), ...Object.keys(spec.resources?.limits ?? {})]);
  return [...keys].sort(byRank).flatMap((key): Budget[] => {
    const unit = unitOf(key);
    const whole = (text: string | undefined): number | undefined => {
      const value = quantityOf(text);
      return value === undefined ? undefined : key === 'cpu' ? Math.round(value * 1000) : value;
    };

    const running = containers.filter(({ container, kind }) => kind === 'regular' || container.restartPolicy === 'Always');
    // `running` lists the containers in the spec's order, which puts the sidecars (init containers) before the containers; the init peak is read over all the init containers in order.
    const parts: BudgetPart[] = [];
    let sum = 0;
    let limitSum = 0;
    let everyLimit = true;
    for (const { container, kind } of running) {
      const stated = whole(container.requests[key]);
      const limit = whole(container.limits[key]);
      const request = stated ?? limit;
      if (request !== undefined && request > 0) {
        parts.push({ container: container.name, kind, value: amountOf(key, request), hatch: stated === undefined });
        sum += request;
      }

      limitSum += limit ?? 0;
      // A container has a limit when it is not zero: the kubelet counts none and zero alike. An init container is judged below, by what runs beside it.
      if (kind === 'regular' && (limit ?? 0) === 0) {
        everyLimit = false;
      }
    }

    let sidecars = 0;
    let peak = 0;
    let sidecarLimits = 0;
    let initLimitPeak = 0;
    for (const { container } of containers.filter(({ kind }) => kind === 'init')) {
      const request = whole(container.requests[key]) ?? whole(container.limits[key]) ?? 0;
      const own = whole(container.limits[key]) ?? 0;
      const sidecar = container.restartPolicy === 'Always';
      if (sidecar) {
        sidecars += request;
        sidecarLimits += own;
        peak = Math.max(peak, sidecars);
      } else {
        peak = Math.max(peak, sidecars + request);
      }

      // What the kubelet counts for an init container's limit (`AggregateContainerLimits`): its own and those of the sidecars started before it, or for a sidecar those of the sidecars so far. None at all: the Pod has no limit.
      const cumulative = sidecar ? sidecarLimits : own + sidecarLimits;
      if (cumulative === 0) {
        everyLimit = false;
      }

      initLimitPeak = Math.max(initLimitPeak, cumulative);
    }

    const overhead = whole(spec.overhead[key]);
    const podRequest = whole(spec.resources?.requests[key]);
    const podLimit = whole(spec.resources?.limits[key]);
    const total = (podRequest ?? Math.max(sum, peak)) + (overhead ?? 0);
    if (total === 0 && podLimit === undefined && limitSum === 0) {
      return [];
    }

    const limits = running.length > 0 && everyLimit && limitSum > 0 ? amountOf(key, Math.max(limitSum, initLimitPeak)) : undefined;
    const bound = podLimit === undefined ? limits : amountOf(key, podLimit);
    return [
      {
        key,
        label: labelOf(key),
        unit,
        parts,
        overhead: overhead === undefined ? undefined : amountOf(key, overhead),
        total: amountOf(key, total),
        limits,
        initPeak: peak > sum ? amountOf(key, peak) : undefined,
        podRequest: podRequest === undefined ? undefined : amountOf(key, podRequest),
        podLimit: podLimit === undefined ? undefined : amountOf(key, podLimit),
        valueText: `${quantityText(unit, amountOf(key, total))} / ${bound === undefined ? '\u2014' : quantityText(unit, bound)}`,
      },
    ];
  });
}

/**
 * What the Pod holds of each resource while it runs, as the scheduler counts it (the `PodRequests` of the kubelet's helpers): the containers that keep running (the containers and the sidecars) add up; an init container needs
 * its own request and those of the sidecars started before it, and the greatest of these is the peak of the Pod's start; the Pod asks for the greater of the two, and for the overhead of its runtime beside. Worked out once for a spec.
 */
export const budgetOf = perSpec(budgetOfSpec);
