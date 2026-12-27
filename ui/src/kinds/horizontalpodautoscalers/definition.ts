import { column, typeOf, type KindDefinition } from '../definition';
import { DELETING, DELETION_PATH, DELETING_CHOICE, deletingOption } from '../leaving';
import { ageCell, countCell, namesCell, statusCell, textCell } from '../display';
import { member, text } from '../object';
import { resourceFilters } from '../resourceFilters';

import { horizontalPodAutoscalerOverview } from './detail';
import {
  horizontalPodAutoscalerRecord,
  horizontalPodAutoscalerRow,
  horizontalPodAutoscalerRows,
  horizontalPodAutoscalerSearchText,
  type HorizontalPodAutoscalerRow,
} from './row';

// The HorizontalPodAutoscaler definition, as the mock's `PRINTER.HorizontalPodAutoscaler` has it (MOCK k8s-resource-definitions.js:808-811; ch17 K60.3): after the name, Status, Reference (the mock's `targetRef`),
// Targets, Replicas and Age. The wide set (Min pods, Max pods) and the Columns chooser's wait for the list page to have them.
// The objects are autoscaling/v2, which the plugin's catalog reads as the preferred version.

const identity = {
  group: 'autoscaling',
  version: 'v2',
  resource: 'horizontalpodautoscalers',
} as const;

const filters = resourceFilters(horizontalPodAutoscalerRecord, [
  {
    id: 'state',
    label: 'Status',
    aliases: ['State'],
    visual: { icon: 'activity', tone: 'purple' },
    description: 'Match the scaling state reported by the controller.',
    kind: 'choice',
    options: [
      { value: 'scaling-active', label: 'Scaling active', visual: { role: 'healthy' } },
      { value: 'limited', label: 'Limited', visual: { role: 'attention' } },
      { value: 'unable-to-scale', label: 'Unable to scale', visual: { role: 'error' } },
      deletingOption,
    ],
    paths: ['/status/conditions/*/type', '/status/conditions/*/status', DELETION_PATH],
    read: ({ status }) => {
      switch (status?.word) {
        case DELETING: return DELETING_CHOICE;
        case 'Scaling active': return 'scaling-active';
        case 'Limited': return 'limited';
        case 'Unable to scale': return 'unable-to-scale';
        default: return undefined;
      }
    },
  },
  {
    id: 'target-kind',
    label: 'Target kind',
    visual: { icon: 'target', tone: 'blue' },
    description: 'Match the exact Kubernetes kind this autoscaler targets.',
    kind: 'string',
    suggest: 'observed',
    paths: ['/spec/scaleTargetRef/kind'],
    read: (_, body) => text(member(member(body.spec, 'scaleTargetRef'), 'kind')) || undefined,
  },
  {
    id: 'current-replicas',
    label: 'Current replicas',
    visual: { icon: 'scaling', tone: 'blue' },
    description: 'Match the exact current replica count reported by the controller.',
    kind: 'string',
    suggest: 'observed',
    paths: ['/status/currentReplicas'],
    read: ({ replicas }) => replicas !== undefined && Number.isSafeInteger(replicas) && replicas >= 0 ? String(replicas) : undefined,
  },
]);

export const horizontalPodAutoscalerDefinition: KindDefinition<HorizontalPodAutoscalerRow> = {
  identity,
  type: typeOf(identity),
  kind: 'HorizontalPodAutoscaler',
  shortNames: ['hpa'],
  namespaced: true,
  nouns: { one: 'HorizontalPodAutoscaler', other: 'HorizontalPodAutoscalers' },
  page: 'horizontalpodautoscalers',
  tile: { icon: 'scaling', tone: 'blue' },
  model: {
    row: horizontalPodAutoscalerRow,
    rows: horizontalPodAutoscalerRows,
    searchText: horizontalPodAutoscalerSearchText,
    record: horizontalPodAutoscalerRecord,
  },
  reads: [
    '/spec/scaleTargetRef/kind',
    '/spec/scaleTargetRef/name',
    '/spec/metrics/*/type',
    '/spec/metrics/*/resource',
    '/status/currentReplicas',
    '/status/currentMetrics/*/type',
    '/status/currentMetrics/*/resource',
    '/status/conditions/*/type',
    '/status/conditions/*/status',
  ],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 150 px holds the longest state word of an autoscaler, `Unable to scale`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 150, 'left', 'text'),
    column('reference', 'Reference', 'flex', 72, 'left', 'text'),
    column('targets', 'Targets', 'flex', 72, 'left', 'text'),
    column('replicas', 'Replicas', 'fixed', 72, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, 'The autoscaler has not reported yet.'),
    },
    {
      id: 'reference',
      sortValue: (row) => row.reference,
      display: ({ reference }) => textCell(reference, 'The autoscaler names no target.'),
    },
    // Every metric, joined by a comma and a space; the column cuts what does not fit.
    {
      id: 'targets',
      sortValue: (row) => row.targets?.join(', '),
      display: ({ targets }) => namesCell(targets, Infinity, 'The autoscaler names no metric.'),
    },
    {
      id: 'replicas',
      sortValue: (row) => row.replicas,
      display: ({ replicas }) => countCell(replicas, 'The autoscaler reports no current replicas.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The HorizontalPodAutoscaler has no creation time.'),
    },
  ],
  detail: {
    page: 'horizontalpodautoscaler',
    identity: ['namespace', 'name'],
    overview: horizontalPodAutoscalerOverview,
    hostDelete: true,
  },
};
