import type { DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, momentFact, overviewModel, presentSections, refFact, textFact, type KindOverview } from '../detail/overview';
import { columnsOf, type CellRow } from '../detail/table';
import { timeOf } from '../fields';
import { count, isObject, member, objects, text, type Json } from '../object';

import { horizontalPodAutoscalerRow } from './row';

// The page of one HorizontalPodAutoscaler: what it scales (a link), between which counts, what each metric reads against its target, and the conditions its controller writes.

const NOTHING: Json = {};
const UNKNOWN = 'Not known';

const METRIC_COLUMNS = columnsOf([{ id: 'metric', header: 'Metric' }, { id: 'current', header: 'Current', width: 140 }, { id: 'target', header: 'Target', width: 100 }]);

/** The member of a metric that holds it, by the metric's type. */
const SOURCES: Readonly<Record<string, string>> = { Resource: 'resource', ContainerResource: 'containerResource', Pods: 'pods', Object: 'object', External: 'external' };

/** A metric of the spec or of the status: what it names, and the key by which the reading of one is found in the other. */
function metricOf(metric: Json): { readonly key: string; readonly name: string; readonly source: unknown } {
  const type = text(metric.type) ?? '';
  const source = member(metric, SOURCES[type] ?? '');
  const named = text(member(source, 'name')) ?? text(member(member(source, 'metric'), 'name'));
  const container = text(member(source, 'container'));
  const object = member(source, 'describedObject');
  const on = object === undefined ? '' : ` on ${text(member(object, 'kind'))} ${text(member(object, 'name'))}`;
  const name = named === undefined ? type : `${named}${container === undefined ? '' : ` of container ${container}`}${on}${type === 'External' ? ' (external)' : ''}`;
  return { key: JSON.stringify([type, name, member(member(source, 'metric'), 'selector')]), name, source };
}

/** What each metric of the spec reads against its target, in the unit the target is stated in; a reading the controller has not taken is not known. */
function metricRows(spec: readonly Json[], status: readonly Json[]): readonly CellRow[] {
  const readings = new Map(status.map((metric) => {
    const { key, source } = metricOf(metric);
    return [key, member(source, 'current')] as const;
  }));
  return spec.map((metric, index): CellRow => {
    const { key, name, source } = metricOf(metric);
    const target = member(source, 'target');
    const current = readings.get(key);
    let unit = '';
    let reads: string | undefined;
    let aims: string | undefined;
    const utilization = count(member(target, 'averageUtilization'));
    if (utilization !== undefined) {
      const percent = count(member(current, 'averageUtilization'));
      const amount = text(member(current, 'averageValue'));
      unit = ', % of request';
      reads = percent === undefined ? undefined : `${percent}%${amount === undefined ? '' : ` (${amount})`}`;
      aims = `${utilization}%`;
    } else if (member(target, 'averageValue') !== undefined) {
      unit = ', average per Pod';
      reads = text(member(current, 'averageValue'));
      aims = text(member(target, 'averageValue'));
    } else {
      reads = text(member(current, 'value'));
      aims = text(member(target, 'value'));
    }

    return {
      id: `metric-${index}`,
      cells: { metric: { kind: 'text', text: `${name}${unit}` }, current: { kind: 'text', text: reads ?? UNKNOWN }, target: { kind: 'text', text: aims ?? UNKNOWN } },
    };
  });
}

export const horizontalPodAutoscalerOverview = overviewModel((host, resolve): KindOverview => {
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const row = horizontalPodAutoscalerRow(host);
  const meta = detailMeta(body.metadata);
  const target = member(body.spec, 'scaleTargetRef');
  const kind = text(member(target, 'kind'));
  const name = text(member(target, 'name'));
  const conditions = conditionInputs(member(body.status, 'conditions'));
  const condition = (type: string) => conditions?.find((candidate) => candidate.type === type);
  // The status says zero, or leaves the current count out, for a target it could not read and for a count it could not work out: a zero is one only where the controller could.
  const reads = condition('AbleToScale')?.status === 'True';
  const active = condition('ScalingActive');
  const computes = reads && (active?.status !== 'False' || active.reason === 'ScalingDisabled');
  const replicas = (field: string, known: boolean): string => {
    const value = count(member(body.status, field)) ?? 0;
    return value > 0 || known ? value.toLocaleString('en-US') : UNKNOWN;
  };
  // The controller's own words for a scale it could not do: it stops at the first of these that is False.
  const stopped = conditions?.find((candidate) => (candidate.type === 'AbleToScale' || candidate.type === 'ScalingActive') && candidate.status === 'False');
  const metrics = metricRows(objects(member(body.spec, 'metrics')) ?? [], objects(member(body.status, 'currentMetrics')) ?? []);
  return {
    state: row.status,
    createdAt: row.createdAt,
    details: facts(
      refFact('target', 'Target', kind === undefined || name === undefined ? undefined : { kind, name, namespace: meta.namespace }, { text: row.reference, resolve }),
      textFact('min', 'Min replicas', count(member(body.spec, 'minReplicas'))?.toLocaleString('en-US')),
      textFact('max', 'Max replicas', count(member(body.spec, 'maxReplicas'))?.toLocaleString('en-US')),
      textFact('current', 'Current replicas', replicas('currentReplicas', reads)),
      textFact('desired', 'Desired replicas', replicas('desiredReplicas', computes)),
      textFact('why', 'Why it does not scale', stopped?.message, { wide: true }),
      momentFact('lastScale', 'Last scaled', timeOf(text(member(body.status, 'lastScaleTime')))),
    ),
    sections: presentSections(metrics.length === 0
      ? undefined
      : { id: 'metrics', kind: 'table', title: 'Metrics', count: metrics.length, priority: 20, placement: 'main', columns: METRIC_COLUMNS, rows: metrics, getRowKey: (metric) => metric.id } satisfies DetailTableSection<CellRow>),
    conditions: conditionRows(conditions),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
