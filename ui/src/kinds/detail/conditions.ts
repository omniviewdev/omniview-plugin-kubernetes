import type { StatusRole } from '@omniviewdev/kit';

// The Conditions of any object, as the mock draws them (MOCK `conditionRole`, `conditionsSection`; K59 and K61.3): one table of roles for every kind, because a condition has one role wherever
// it is said. The Pod page's table (`pod/overview/model.ts`) is the same rule, and `conditions.test.ts` holds the two to the same answers.

/** What a condition of an object says, as the API serves it. */
export type ConditionInput = {
  readonly type?: string | undefined;
  readonly status?: string | undefined;
  readonly reason?: string | undefined;
  readonly message?: string | undefined;
  readonly lastTransitionTime?: string | undefined;
};

export type ConditionRow = {
  readonly key: string;
  readonly type: string;
  readonly role: StatusRole;
  readonly status: string;
  readonly reason: string | undefined;
  /** What the condition says in words: the tip of its type and its reason. */
  readonly message: string | undefined;
  /** Epoch milliseconds. */
  readonly changedAt: number | undefined;
};

/** A condition whose `True` is good news. With `ADVERSE` and `REMAINING` it is every type a role is said for: a node agent, a readiness gate and another author's controller name their own, and a name does not say which way is good. */
const GOOD = /^(?:Ready|Available|ContainersReady|Initialized|PodScheduled|PodReadyToStartContainers|Progressing|Established|NamesAccepted|Healthy|Complete|SuccessCriteriaMet|DisruptionAllowed|AbleToScale|ScalingActive|Approved|Accepted|Programmed|ResolvedRefs)$/;

/** A condition whose `True` is a problem: pressure, a failure (a Namespace's deletion has three: discovery, group versions, content; a Job about to fail has one), an unavailable network, an autoscaler held at its limit. */
const ADVERSE = /^(?:.*Pressure|.*Failure|.*Failed|FailureTarget|NetworkUnavailable|Degraded|Dangling|Stalled|Throttled|ScalingLimited|Denied|Terminating|NonStructuralSchema|DisruptionTarget|.*Error)$/;

/** A condition that says what remains of work still going: `True` while it is in progress, `False` once nothing is left (what remains of a Namespace that is being deleted: its content, its finalizers). */
const REMAINING = /^.*Remaining$/;

/** A type that names readiness or completion, or a failure: when it is bad news it is an error, not only a thing to look at. */
const MEANS_TROUBLE = /^(?:Ready|Available|ContainersReady|Established|Healthy|Complete|Failed|ReplicaFailure|Degraded)$/;

/**
 * The role a condition is drawn with: for a type that is good or bad news, `healthy` when the status is the good one; a bad one of a type that names readiness is an error, any other bad one needs attention, and so does a status
 * that is not known. A condition of what remains is the work in progress while it is `True`, and healthy while it is `False`. Every other type is `info`, whatever its status: it is never guessed. The deletion conditions of a
 * Namespace follow what they say, not the mock's table (which has no pattern for them and reads a `False` failure as attention and a `True` remainder as healthy: the inverse): the lead's ruling for K2c-1, recorded in the
 * status file's Spec errata.
 */
export function conditionRole(type: string, status: string | undefined, gate = false): StatusRole {
  // A Pod names its readiness gates, so `True` is good for them whatever they are called: a gate is never judged by its name.
  if (gate) {
    return status === 'True' ? 'healthy' : 'attention';
  }

  if (REMAINING.test(type) && (status === 'True' || status === 'False')) {
    return status === 'True' ? 'progress' : 'healthy';
  }

  // `NoError` and `NoFailure` say that there is none: their name is no reason to read `True` as bad.
  const adverse = ADVERSE.test(type) && !/^No[A-Z]/.test(type);
  if (!adverse && !GOOD.test(type) && !REMAINING.test(type)) {
    return 'info';
  }

  if (status !== 'True' && status !== 'False') {
    return 'attention';
  }

  return (status === 'True') !== adverse ? 'healthy' : MEANS_TROUBLE.test(type) ? 'error' : 'attention';
}

const present = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value);

/**
 * One row per condition, in the order the API gives them. An object with none has no rows, and its section is not drawn. `gates` are the types a Pod names as its readiness gates: their `True` is good news because the Pod says so.
 * A row is named by its type and by how many of that type came before it, so that a condition that comes or goes renames no other.
 */
export function conditionRows(conditions: readonly ConditionInput[] | undefined, gates: readonly string[] = []): readonly ConditionRow[] {
  const seen = new Map<string, number>();
  return (conditions ?? []).map((condition) => {
    const type = condition.type ?? '';
    const nth = seen.get(type) ?? 0;
    seen.set(type, nth + 1);
    const changed = Date.parse(condition.lastTransitionTime ?? '');
    return {
      key: `${type}:${nth}`,
      type,
      role: conditionRole(type, condition.status, gates.includes(type)),
      status: condition.status ?? 'Unknown',
      reason: present(condition.reason),
      message: present(condition.message),
      changedAt: Number.isFinite(changed) ? changed : undefined,
    };
  });
}

/**
 * Whether a row is one the heading counts as not OK: something is broken. A limit or a choice that holds is worth a look and breaks nothing: a disruption budget with no disruption to spare (unless it could not be computed), an
 * autoscaler held at its limit, and one that is switched off.
 */
export function notOk({ type, role, reason }: ConditionRow): boolean {
  if (role === 'error') {
    return true;
  }

  const held = type === 'ScalingLimited' || (type === 'DisruptionAllowed' && reason !== 'SyncFailed') || (type === 'ScalingActive' && reason === 'ScalingDisabled');
  return role === 'attention' && !held;
}
