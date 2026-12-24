import { formatElapsed } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { podSpecModel } from '../../podspec/model';
import type { PodSpecDetail } from '../../podspec/object';
import { conditionRows, type ConditionInput } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, controllerOf, detailMeta, templateSpecOf, type DetailMeta } from '../detail/object';
import { facts, momentFact, overviewModel, refFact, runningFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact } from '../detail/provenance';
import { count, isObject, type Json } from '../object';

import { completionsText, jobRow, type JobRow } from './row';

// The page of one Job: what it says of the object a record holds, from the mock's `OVERVIEW.Job` (MOCK k8s-resource-definitions.js; K59). The values are the API's (decision A19) and the words are the
// mock's. The header's word is the list's (`jobRow`, kubectl's printJob), so the page and the row never disagree about what state the Job is in. The template's containers and volumes are drawn as a Pod's are (`../../podspec/`); the related Pods are not
// here: the status file of K2c-1 says what each needs.

/** The part of a Job that its page reads, beyond what its list reads (`./object.ts`). */
export type JobDetail = {
  readonly metadata: DetailMeta;
  readonly spec: {
    /** What the Pod template says: its containers and volumes. */
    readonly template: PodSpecDetail;
    readonly parallelism?: number | undefined;
    readonly backoffLimit?: number | undefined;
    readonly activeDeadlineSeconds?: number | undefined;
    readonly ttlSecondsAfterFinished?: number | undefined;
  };
  /** The conditions of the status; undefined when the object states none. */
  readonly conditions?: readonly ConditionInput[] | undefined;
};

const NOTHING: Json = {};

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function jobDetail(host: HostRecord): JobDetail {
  const body = host.record.body;
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const specification = isObject(spec) ? spec : {};
  return {
    metadata: detailMeta(metadata),
    spec: {
      template: templateSpecOf(specification),
      parallelism: count(specification.parallelism),
      backoffLimit: count(specification.backoffLimit),
      activeDeadlineSeconds: count(specification.activeDeadlineSeconds),
      ttlSecondsAfterFinished: count(specification.ttlSecondsAfterFinished),
    },
    conditions: isObject(status) ? conditionInputs(status.conditions) : undefined,
  };
}

/**
 * How long a finished Job took, in the Duration row that a running Job has as the time since it started (`took 12 s` was the note that followed the state). A Job that does not state its start or its end has no row: no figure is made
 * up. Why a Job failed is the Failed condition's reason, in the Conditions table, and how far a running one is is the Completions row: the note said both again.
 */
function tookOf({ status, startedAt, finishedAt }: JobRow): string | undefined {
  return status?.word === 'Complete' && startedAt !== undefined && finishedAt !== undefined ? formatElapsed((finishedAt - startedAt) / 1000) : undefined;
}

/** The Pod page's time-free rule (`../pod/overview/model.ts` STARTED_AFTER_MS): a Job starts a moment after it is made, and the header's age already says so. */
const STARTED_AFTER_MS = 60_000;

export const jobOverview = overviewModel((host, resolve): KindOverview => {
  const row = jobRow(host);
  const detail = jobDetail(host);
  const { metadata, spec, conditions } = detail;
  const owner = controllerOf(metadata.ownerReferences);
  const { startedAt, createdAt } = row;
  const late = startedAt !== undefined && (createdAt === undefined || startedAt - createdAt >= STARTED_AFTER_MS);
  return {
    state: row.status,
    createdAt,
    template: podSpecModel(spec.template, metadata.namespace, host.addressKey),
    details: facts(
      textFact('completions', 'Completions', row.completions === undefined ? undefined : completionsText(row.completions)),
      textFact('parallelism', 'Parallelism', spec.parallelism === undefined ? undefined : String(spec.parallelism)),
      textFact('backoff', 'Backoff limit', spec.backoffLimit === undefined ? undefined : String(spec.backoffLimit)),
      refFact('owner', 'Owner', owner === undefined ? undefined : { kind: owner.kind, name: owner.name, namespace: metadata.namespace }, { resolve }),
      momentFact('started', 'Started', late ? startedAt : undefined),
      runningFact('duration', 'Duration', row.status?.word === 'Running' ? startedAt : undefined),
      textFact('duration', 'Duration', tookOf(row)),
      textFact('deadline', 'Time limit', spec.activeDeadlineSeconds === undefined || spec.activeDeadlineSeconds <= 0 ? undefined : formatElapsed(spec.activeDeadlineSeconds)),
      textFact('cleanup', 'Cleaned up', spec.ttlSecondsAfterFinished === undefined ? undefined : `${formatElapsed(spec.ttlSecondsAfterFinished)} after it finishes`),
      helmReleaseFact(metadata),
    ),
    conditions: conditionRows(conditions),
    labels: labelModels(metadata.labels),
    annotations: annotationModels(metadata.annotations),
  };
});

/** The counts of a Job's status that are its pods: the ones that run (`active`), finished (`succeeded`), failed (`failed`) and are being deleted (`terminating`). The API leaves a count that is zero out, so a Job that never started (a suspended one) says none. */
export const jobPodCounts = ['active', 'succeeded', 'failed', 'terminating'] as const;

/** The counts of a Job's status that are pods a forward can reach: `active`, the pods that are pending or running and are not being deleted. A Job's finished pods (`succeeded`, `failed`) run nothing, and the host's forwarder takes a running pod only. */
export const jobRunningCounts = ['active'] as const;
