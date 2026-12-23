// What the backend says a Namespace holds (`pkg/plugin/resource/editor_namespace_summary.go`): in the summary (`kubernetes.namespace-summary.v1`) the counts of objects by kind and the workloads that are not running as they should, and in the quotas and limit ranges
// (`kubernetes.namespace-limits.v1`) how much of each ResourceQuota is used and what the LimitRanges bound. Every number and every verdict is the backend's: the page reads no list of Pods or of anything else and derives nothing from other objects; this file only
// checks the shape of what it was told, so that an answer of another shape is a failed read and never a page of zeros.

/** The ids of the two reads of what a Namespace holds, as the backend declares them: the summary, which the host keeps current as the Namespace's objects change, and the quotas and limit ranges, which nothing follows. */
export const NAMESPACE_SUMMARY_ACTION = 'kubernetes.namespace-summary.v1';
export const NAMESPACE_LIMITS_ACTION = 'kubernetes.namespace-limits.v1';

/** How a part was read: `forbidden` when the user may not read it, `unavailable` when the read failed. Neither is a count of none. */
export type PartState = 'ok' | 'forbidden' | 'unavailable';

export type KindCount = {
  /** The kind's type token (`k8s:apps/deployments`). */
  readonly type: string;
  /** The kind as the API spells it (`Deployment`). */
  readonly kind: string;
  readonly state: PartState;
  /** Present only when the kind was read. */
  readonly count?: number;
  /** The count is a floor: the backend stopped reading pages. */
  readonly atLeast: boolean;
};

export type FailingWorkload = {
  readonly type: string;
  readonly kind: string;
  readonly name: string;
  /** `failing` cannot run; `degraded` runs short. */
  readonly severity: 'failing' | 'degraded';
  readonly reason: string;
  readonly message: string;
};

export type WorkloadHealth = {
  readonly state: PartState;
  /** How many workloads the backend looked at. */
  readonly evaluated: number;
  /** A kind had more than one page of workloads and the rest was not read. */
  readonly truncated: boolean;
  /** How many that are not running as they should the answer does not name. */
  readonly omitted: number;
  readonly failing: readonly FailingWorkload[];
};

export type QuotaResource = {
  readonly name: string;
  /** The API's own quantity, as it prints it (`1500m`, `4Gi`, `10`). */
  readonly hard: string;
  readonly used: string;
  /** Used over hard, from the API's quantities; absent for a quota that allows none. */
  readonly ratio?: number;
};

export type Quota = { readonly name: string; readonly scopes: readonly string[]; readonly resources: readonly QuotaResource[] };

/** What a limit bounds, by resource, as the API's own quantities. */
export type LimitBounds = Readonly<Record<string, string>>;

export type Limit = {
  /** `Container`, `Pod` or `PersistentVolumeClaim`. */
  readonly type: string;
  readonly min?: LimitBounds;
  readonly max?: LimitBounds;
  readonly default?: LimitBounds;
  readonly defaultRequest?: LimitBounds;
  readonly maxLimitRequestRatio?: LimitBounds;
};

export type LimitRange = { readonly name: string; readonly limits: readonly Limit[] };

export type NamespaceSummary = {
  readonly namespace: string;
  readonly counts: readonly KindCount[];
  readonly workloads: WorkloadHealth;
};

/** What the Namespace's ResourceQuotas and LimitRanges say: a read of their own, so that a change of the objects the summary follows does not read them again. */
export type NamespaceLimits = {
  readonly namespace: string;
  readonly quotas: { readonly state: PartState; readonly items: readonly Quota[] };
  readonly limitRanges: { readonly state: PartState; readonly items: readonly LimitRange[] };
};

const invalid = (): never => {
  throw new TypeError('Invalid Namespace summary.');
};

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isState = (value: unknown): value is PartState => value === 'ok' || value === 'forbidden' || value === 'unavailable';

function listOf<T>(value: unknown, read: (item: unknown) => T): readonly T[] {
  return Array.isArray(value) ? (value as unknown[]).map(read) : invalid();
}

function textOf(value: unknown): string {
  return isText(value) ? value : invalid();
}

function stateOf(value: unknown): PartState {
  return isState(value) ? value : invalid();
}

function countOf(value: unknown): number {
  return isCount(value) ? value : invalid();
}

function kindCount(value: unknown): KindCount {
  if (!isObject(value)) {
    return invalid();
  }

  const state = stateOf(value.state);
  // A kind that was not read has no count, and one that was has: a count that is there for a part that was not read is an answer that contradicts itself.
  if ((state === 'ok') !== (value.count !== undefined)) {
    return invalid();
  }

  return { type: textOf(value.type), kind: textOf(value.kind), state, ...(state === 'ok' ? { count: countOf(value.count) } : {}), atLeast: value.atLeast === true };
}

function failingWorkload(value: unknown): FailingWorkload {
  if (!isObject(value) || (value.severity !== 'failing' && value.severity !== 'degraded')) {
    return invalid();
  }

  return { type: textOf(value.type), kind: textOf(value.kind), name: textOf(value.name), severity: value.severity, reason: textOf(value.reason), message: textOf(value.message) };
}

function bounds(value: unknown): LimitBounds | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isObject(value) || !Object.values(value).every(isText)) {
    return invalid();
  }

  return value as LimitBounds;
}

function limit(value: unknown): Limit {
  if (!isObject(value)) {
    return invalid();
  }

  const given = (key: 'min' | 'max' | 'default' | 'defaultRequest' | 'maxLimitRequestRatio') => {
    const found = bounds(value[key]);
    return found === undefined ? {} : { [key]: found };
  };
  return { type: textOf(value.type), ...given('min'), ...given('max'), ...given('default'), ...given('defaultRequest'), ...given('maxLimitRequestRatio') };
}

function quotaResource(value: unknown): QuotaResource {
  if (!isObject(value) || (value.ratio !== undefined && (typeof value.ratio !== 'number' || !Number.isFinite(value.ratio) || value.ratio < 0))) {
    return invalid();
  }

  return { name: textOf(value.name), hard: textOf(value.hard), used: textOf(value.used), ...(value.ratio === undefined ? {} : { ratio: value.ratio }) };
}

function quota(value: unknown): Quota {
  return isObject(value) ? { name: textOf(value.name), scopes: listOf(value.scopes, textOf), resources: listOf(value.resources, quotaResource) } : invalid();
}

function limitRange(value: unknown): LimitRange {
  return isObject(value) ? { name: textOf(value.name), limits: listOf(value.limits, limit) } : invalid();
}

/** The quotas and limit ranges the backend answered, or a `TypeError` for an answer of any other shape. */
export function decodeNamespaceLimits(value: unknown): NamespaceLimits {
  if (!isObject(value) || !isObject(value.quotas) || !isObject(value.limitRanges)) {
    return invalid();
  }

  const { quotas, limitRanges } = value;
  return {
    namespace: textOf(value.namespace),
    quotas: { state: stateOf(quotas.state), items: listOf(quotas.items, quota) },
    limitRanges: { state: stateOf(limitRanges.state), items: listOf(limitRanges.items, limitRange) },
  };
}

/** The summary the backend answered, or a `TypeError` for an answer of any other shape. */
export function decodeNamespaceSummary(value: unknown): NamespaceSummary {
  if (!isObject(value) || !isObject(value.workloads)) {
    return invalid();
  }

  const { workloads } = value;
  return {
    namespace: textOf(value.namespace),
    counts: listOf(value.counts, kindCount),
    workloads: {
      state: stateOf(workloads.state),
      evaluated: countOf(workloads.evaluated),
      truncated: workloads.truncated === true,
      omitted: countOf(workloads.omitted),
      failing: listOf(workloads.failing, failingWorkload),
    },
  };
}
