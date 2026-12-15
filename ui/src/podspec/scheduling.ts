import { formatElapsed } from '@omniviewdev/kit';

import type { PodDetail } from '../pod/data/object';

import type { LabelSelector, NodeTerm, PodSpecDetail, PodTerm, Requirement, Toleration } from './object';

// Where a Pod may run and why it did not: the node selector, the affinities (what the Pod must have beside it and what it prefers, with the weight of each preference), the spread across a topology, the taints it tolerates, its priority and
// its scheduler. Each requirement is one short phrase of the key, the operator and the values. The tolerations every Pod is given are not shown. Pure and time-free.

/** A Pod's wish to be beside the Pods that a selector finds, or away from them, in the topology the key names. */
export type PodAffinityRow = {
  readonly selector: readonly string[];
  readonly topology: string;
  readonly required: boolean;
  /** The weight, 1 to 100, of a wish the scheduler only weighs. */
  readonly weight: number | undefined;
  readonly namespaces: readonly string[];
};

export type SpreadRow = {
  readonly topology: string;
  readonly skew: number | undefined;
  /** The Pod is not placed where it would go past the skew; otherwise it is placed anyway. */
  readonly hard: boolean;
  readonly selector: readonly string[];
  readonly minDomains: number | undefined;
};

export type Placement = {
  /** The node a Pod was placed on. */
  readonly node: string | undefined;
  readonly selector: readonly string[];
  /** The alternatives of node affinity that the Pod requires, any one of which will do, each a list of requirements that all must hold. */
  readonly required: readonly (readonly string[])[];
  readonly preferred: ReadonlyArray<{ readonly weight: number; readonly requirements: readonly string[] }>;
  readonly together: readonly PodAffinityRow[];
  readonly apart: readonly PodAffinityRow[];
  readonly spread: readonly SpreadRow[];
  readonly tolerations: readonly string[];
  readonly priority: { readonly name: string | undefined; readonly value: number | undefined; readonly preemption: string | undefined } | undefined;
  /** The scheduler, when it is not the default one. */
  readonly scheduler: string | undefined;
  readonly runtime: string | undefined;
  readonly gates: readonly string[];
  /** What the scheduler says of a Pod it could not place. */
  readonly unscheduled: string | undefined;
};

function requirementText({ key, operator, values }: Requirement): string {
  const [first = ''] = values;
  switch (operator) {
    case 'In':
      return values.length === 1 ? `${key} = ${first}` : `${key} \u2208 ${values.join(', ')}`;
    case 'NotIn':
      return values.length === 1 ? `${key} \u2260 ${first}` : `${key} \u2209 ${values.join(', ')}`;
    case 'Exists':
      return key;
    case 'DoesNotExist':
      return `no ${key}`;
    case 'Gt':
      return `${key} > ${first}`;
    case 'Lt':
      return `${key} < ${first}`;
    default:
      return `${key} ${operator} ${values.join(', ')}`.trim();
  }
}

const selectorText = (selector: LabelSelector | undefined): readonly string[] => [
  ...Object.entries(selector?.matchLabels ?? {}).map(([key, value]) => `${key} = ${value}`),
  ...(selector?.matchExpressions ?? []).map(requirementText),
];

const termText = (term: NodeTerm): readonly string[] => [...term.expressions, ...term.fields].map(requirementText);

function affinityRow(term: PodTerm, required: boolean, weight?: number): PodAffinityRow {
  return { selector: selectorText(term.selector), topology: term.topologyKey, required, weight, namespaces: term.namespaces };
}

/** The tolerations of the Pods every Pod is given: the platform tolerates a node that is not ready or not reachable for five minutes. */
const DEFAULTS: readonly string[] = ['node.kubernetes.io/not-ready', 'node.kubernetes.io/unreachable'];

const isDefaultToleration = ({ key, operator, value, effect, seconds }: Toleration): boolean =>
  key !== undefined && DEFAULTS.includes(key) && operator === 'Exists' && value === undefined && effect === 'NoExecute' && seconds === 300;

function tolerationText({ key, operator = 'Equal', value, effect, seconds }: Toleration): string {
  const what = key === undefined || key === '' ? 'everything' : `${key}${operator === 'Equal' && value !== undefined ? ` = ${value}` : ''}`;
  return `${what}${effect === undefined ? '' : ` : ${effect}`}${seconds === undefined ? '' : ` \u00b7 ${formatElapsed(seconds)}`}`;
}

const DEFAULT_SCHEDULER = 'default-scheduler';

/** The placement a spec says, and for a Pod that it could not be placed, why the scheduler says so. */
export function placementOf(spec: PodSpecDetail, pod?: PodDetail): Placement {
  const { affinity } = spec;
  const hasPriority = spec.priorityClassName !== undefined || (spec.priority !== undefined && spec.priority !== 0);
  const waiting = pod?.status.conditions?.find((condition) => condition.type === 'PodScheduled' && condition.status === 'False');
  return {
    node: spec.nodeName,
    selector: Object.entries(spec.nodeSelector).map(([key, value]) => `${key} = ${value}`),
    required: (affinity?.nodeRequired ?? []).map(termText),
    preferred: (affinity?.nodePreferred ?? []).map(({ weight, term }) => ({ weight, requirements: termText(term) })),
    together: [...(affinity?.podRequired ?? []).map((term) => affinityRow(term, true)), ...(affinity?.podPreferred ?? []).map(({ weight, term }) => affinityRow(term, false, weight))],
    apart: [...(affinity?.antiRequired ?? []).map((term) => affinityRow(term, true)), ...(affinity?.antiPreferred ?? []).map(({ weight, term }) => affinityRow(term, false, weight))],
    spread: spec.topologySpread.map((constraint) => ({
      topology: constraint.topologyKey ?? '',
      skew: constraint.maxSkew,
      hard: constraint.whenUnsatisfiable === 'DoNotSchedule',
      selector: selectorText(constraint.selector),
      minDomains: constraint.minDomains,
    })),
    tolerations: spec.tolerations.filter((toleration) => !isDefaultToleration(toleration)).map(tolerationText),
    priority: hasPriority ? { name: spec.priorityClassName, value: spec.priority, preemption: spec.preemptionPolicy === 'Never' ? 'Never' : undefined } : undefined,
    scheduler: spec.schedulerName === undefined || spec.schedulerName === DEFAULT_SCHEDULER ? undefined : spec.schedulerName,
    runtime: spec.runtimeClassName,
    gates: spec.schedulingGates,
    unscheduled: waiting === undefined ? undefined : (waiting.message ?? waiting.reason),
  };
}

/** Whether the placement says nothing: a template that places its Pods nowhere in particular. */
export function placementIsEmpty(placement: Placement): boolean {
  return (
    placement.node === undefined &&
    placement.selector.length === 0 &&
    placement.required.length === 0 &&
    placement.preferred.length === 0 &&
    placement.together.length === 0 &&
    placement.apart.length === 0 &&
    placement.spread.length === 0 &&
    placement.tolerations.length === 0 &&
    placement.priority === undefined &&
    placement.scheduler === undefined &&
    placement.runtime === undefined &&
    placement.gates.length === 0 &&
    placement.unscheduled === undefined
  );
}
