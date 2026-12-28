import type { DetailKvRow } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { podSpecModel } from '../../podspec/model';
import type { PodSpecDetail } from '../../podspec/object';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, templateSpecOf, type DetailMeta } from '../detail/object';
import { facts, momentFact, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact } from '../detail/provenance';
import { describeCron } from '../detail/text';
import { timeOf } from '../fields';
import { count, flag, isObject, objects, text, type Json } from '../object';

import { cronJobRow } from './row';

// The page of one CronJob: what it says of the object a record holds, from the mock's `OVERVIEW.CronJob` (MOCK k8s-resource-definitions.js; K59). The values are the API's (decision A19) and the words are the
// mock's. The header's word is the list's (`cronJobRow`), so the page and the row never disagree. The mock's summary (`next run in 12 min`, `last run 3 min ago`) needs a cron evaluator and a clock, and the
// summary has no kind of item that a clock drives: the status file of K2c-1 records both as not expressed, so the summary is empty.

/** The part of a CronJob that its page reads, beyond what its list reads (`./object.ts`). */
export type CronJobDetail = {
  readonly metadata: DetailMeta;
  readonly spec: {
    /** What the Pod template says: its containers and volumes. */
    readonly template: PodSpecDetail;
    readonly schedule?: string | undefined;
    readonly timeZone?: string | undefined;
    readonly concurrencyPolicy?: string | undefined;
    readonly suspend?: boolean | undefined;
    readonly successfulJobsHistoryLimit?: number | undefined;
    readonly failedJobsHistoryLimit?: number | undefined;
  };
  /** Undefined when the object holds no status at all. `active` is how many Jobs the status lists: the API omits an empty list, so a status without one holds none. */
  readonly status?: { readonly lastScheduleTime?: number | undefined; readonly active: number } | undefined;
};

const NOTHING: Json = {};

/** What the page reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
export function cronJobDetail(host: HostRecord): CronJobDetail {
  const body = host.record.body;
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const specification = isObject(spec) ? spec : NOTHING;
  return {
    metadata: detailMeta(metadata),
    spec: {
      template: templateSpecOf(isObject(specification.jobTemplate) ? specification.jobTemplate.spec : undefined),
      schedule: text(specification.schedule),
      timeZone: text(specification.timeZone),
      concurrencyPolicy: text(specification.concurrencyPolicy),
      suspend: flag(specification.suspend),
      successfulJobsHistoryLimit: count(specification.successfulJobsHistoryLimit),
      failedJobsHistoryLimit: count(specification.failedJobsHistoryLimit),
    },
    status: isObject(status) ? { lastScheduleTime: timeOf(text(status.lastScheduleTime)), active: objects(status.active)?.length ?? 0 } : undefined,
  };
}

/** The schedule in the mock's words, with the expression as its tip, or, for one it has no words for, the expression itself in mono: the cell always shows what the API says. */
function scheduleFact(schedule: string | undefined): DetailKvRow | undefined {
  if (schedule === undefined || schedule === '') {
    return undefined;
  }

  const words = describeCron(schedule);
  return words === undefined ? textFact('schedule', 'Schedule', schedule, { mono: true }) : textFact('schedule', 'Schedule', words, { tip: schedule });
}

export const cronJobOverview = overviewModel((host): KindOverview => {
  const row = cronJobRow(host);
  const { metadata, spec, status } = cronJobDetail(host);
  const { schedule, successfulJobsHistoryLimit: successful, failedJobsHistoryLimit: failed } = spec;
  return {
    state: row.status,
    createdAt: row.createdAt,
    template: podSpecModel(spec.template, metadata.namespace, host.addressKey),
    details: facts(
      scheduleFact(schedule),
      // The expression is its own row only when the first one shows words: otherwise it already is the row.
      schedule === undefined || describeCron(schedule) === undefined ? undefined : textFact('cron', 'Cron expression', schedule, { mono: true }),
      textFact('zone', 'Time zone', spec.timeZone),
      textFact('concurrency', 'Concurrency policy', spec.concurrencyPolicy),
      momentFact('last', 'Last schedule', status?.lastScheduleTime),
      textFact('active', 'Active Jobs', status === undefined ? undefined : String(status.active)),
      // Both limits or none: half a pair would read as the other one being unlimited.
      textFact('history', 'History limits', successful === undefined || failed === undefined ? undefined : `${successful} successful · ${failed} failed`),
      helmReleaseFact(metadata),
    ),
    // A CronJob states no conditions.
    conditions: [],
    labels: labelModels(metadata.labels),
    annotations: annotationModels(metadata.annotations),
  };
});
