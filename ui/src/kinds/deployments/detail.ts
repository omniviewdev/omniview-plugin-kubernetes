import { formatElapsed } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { podSpecModel } from '../../podspec/model';
import type { PodSpecDetail } from '../../podspec/object';
import { conditionRows, type ConditionInput } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta, podTemplateOf, selectorOf, templateSpecOf, statusBehind, strategyOf, type DetailMeta } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact } from '../detail/provenance';
import { counted, selectorItems, strategyText, UPDATING, type SelectorDetail, type StrategyDetail } from '../detail/text';
import { count, flag, isObject, type Json } from '../object';

import { deploymentRow, type DeploymentRow } from './row';

// The page of one Deployment: what it says of the object a record holds, from the mock's `OVERVIEW.Deployment` (MOCK k8s-resource-definitions.js; K59). The values are the API's (decision A19) and the words
// are the mock's. The header's word is the list's (`deploymentRow`), so the page and the row never disagree about what state the Deployment is in. The tables of the template's containers and volumes are drawn as a Pod's are (`../../podspec/`); its health
// checks, the related Pods and ReplicaSets and the aside's Requests and limits are not here: the status file of K2c-1 says what each needs.

/** The part of a Deployment that its page reads, beyond what its list reads (`./object.ts`). */
export type DeploymentDetail = {
  readonly metadata: DetailMeta;
  readonly spec: {
    /** What the Pod template says: its containers and volumes. */
    readonly template: PodSpecDetail;
    readonly paused?: boolean | undefined;
    readonly strategy?: StrategyDetail | undefined;
    readonly selector?: SelectorDetail | undefined;
    /** The service account of the Pods it makes, from the template. */
    readonly serviceAccountName?: string | undefined;
    readonly revisionHistoryLimit?: number | undefined;
    readonly progressDeadlineSeconds?: number | undefined;
    readonly minReadySeconds?: number | undefined;
  };
  /** Undefined when the object holds no status at all. */
  readonly status?: { readonly unavailableReplicas?: number | undefined; readonly observedGeneration?: number | undefined; readonly conditions?: readonly ConditionInput[] | undefined } | undefined;
};

const NOTHING: Json = {};

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function deploymentDetail(host: HostRecord): DeploymentDetail {
  const body = host.record.body;
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const specification = isObject(spec) ? spec : {};
  return {
    metadata: detailMeta(metadata),
    spec: {
      template: templateSpecOf(specification),
      paused: flag(specification.paused),
      strategy: strategyOf(specification.strategy),
      selector: selectorOf(specification.selector),
      serviceAccountName: podTemplateOf(specification).serviceAccountName,
      revisionHistoryLimit: count(specification.revisionHistoryLimit),
      progressDeadlineSeconds: count(specification.progressDeadlineSeconds),
      minReadySeconds: count(specification.minReadySeconds),
    },
    status: isObject(status) ? { unavailableReplicas: count(status.unavailableReplicas), observedGeneration: count(status.observedGeneration), conditions: conditionInputs(status.conditions) } : undefined,
  };
}

/**
 * The Replicas row of the Details card, which was the line that led the first screen (design 12 FS1): `3/3 ready · up to date`, without the state (the chip says it). The ready count is the list's own (ready over what is wanted). The
 * second part is the mock's, with the API's number where the mock computes one: `1 unavailable` is `status.unavailableReplicas`, as `kubectl describe` prints it, and it is left out where the ready count says it already. A status that describes an older spec than the
 * object holds (`statusBehind`) says no count of Pods up to date, which would be against the older template; a pause and the Pods that are unavailable are facts of now and are said as before. A Deployment
 * that says no replica count, or has no status, has no row: no figure is made up.
 */
function replicasOf({ ready, updated }: DeploymentRow, { metadata, spec, status }: DeploymentDetail): string | undefined {
  if (ready === undefined) {
    return undefined;
  }

  const unavailable = status?.unavailableReplicas ?? 0;
  const older = statusBehind(metadata.generation, status?.observedGeneration);
  // Where the Pods that are unavailable are the ones the ready count lacks, naming them again says nothing more; a rollout that is stuck beside ready Pods lacks none.
  const counted = unavailable > 0 && unavailable === ready.total - ready.ready;
  const behind = spec.paused === true ? 'rollout paused' : counted ? undefined : unavailable > 0 ? `${unavailable} unavailable` : older ? UPDATING : (updated ?? 0) < ready.total ? `${updated ?? 0} up to date` : 'up to date';
  return `${ready.ready}/${ready.total} ready${behind === undefined ? '' : ` · ${behind}`}`;
}

const REVISION = 'deployment.kubernetes.io/revision';
const CHANGE_CAUSE = 'kubernetes.io/change-cause';

/** The conditions that may be faults. A pause is the person's choice, and a rollout that still goes on is not available yet as it should not be. */
export function deploymentFaults(conditions: readonly ConditionInput[] | undefined): readonly ConditionInput[] | undefined {
  const rolling = conditions?.some(({ type, status, reason }) => type === 'Progressing' && status === 'True' && reason !== 'NewReplicaSetAvailable') === true;
  return conditions?.filter(({ type, reason }) => reason !== 'DeploymentPaused' && !(rolling && type === 'Available'));
}

export const deploymentOverview = overviewModel((host, resolve): KindOverview => {
  const row = deploymentRow(host);
  const detail = deploymentDetail(host);
  const { metadata, spec, status } = detail;
  const cause = metadata.annotations[CHANGE_CAUSE];
  const account = spec.serviceAccountName;
  return {
    state: row.status,
    createdAt: row.createdAt,
    template: podSpecModel(spec.template, metadata.namespace, host.addressKey),
    details: facts(
      textFact('replicas', 'Replicas', replicasOf(row, detail)),
      textFact('strategy', 'Strategy', strategyText(spec.strategy), { wide: true }),
      textFact('revision', 'Revision', metadata.annotations[REVISION]),
      textFact('cause', 'Change cause', cause, { tip: cause, wide: true }),
      tagsFact('selector', 'Selector', selectorItems(spec.selector), { wide: true }),
      refFact('serviceAccount', 'Service account', account === undefined ? undefined : { kind: 'ServiceAccount', name: account, namespace: metadata.namespace }, { text: account, resolve }),
      textFact('history', 'Revision history', spec.revisionHistoryLimit === undefined ? undefined : counted(spec.revisionHistoryLimit, 'revision')),
      textFact('deadline', 'Progress deadline', spec.progressDeadlineSeconds === undefined ? undefined : formatElapsed(spec.progressDeadlineSeconds)),
      textFact('minReady', 'Minimum ready time', spec.minReadySeconds === undefined || spec.minReadySeconds === 0 ? undefined : formatElapsed(spec.minReadySeconds)),
      helmReleaseFact(metadata),
    ),
    conditions: conditionRows(status?.conditions),
    labels: labelModels(metadata.labels),
    annotations: annotationModels(metadata.annotations),
  };
});

/** The counts of a Deployment's status that are its pods: `status.replicas`, the pods it targets that are not terminated. The API leaves a count that is zero out, so a Deployment scaled to zero says none. */
export const deploymentPodCounts = ['replicas'] as const;
