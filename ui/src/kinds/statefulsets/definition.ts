import { workloadSessions } from '../../forward/workload';
import { workloadPermissionsTab } from '../../rbac/workloadTab';
import { column, typeOf, type KindDefinition } from '../definition';
import { DELETION_PATH } from '../leaving';
import { templateReader } from '../detail/template';
import { replicasWanted, workloadProblem } from '../detail/workloadProblem';
import { ageCell, none, statusCell, watchedRatioCell } from '../display';
import { count, member, text } from '../object';
import { resourceFilters } from '../resourceFilters';
import { problemFilter, workloadRule } from '../verdicts';
import { logsRowMenu } from '../rowActions';
import { workloadStateFilter, workloadStateLegacy } from '../workload';

import { statefulSetOverview, statefulSetPodCounts } from './detail';
import { statefulSetRecord, statefulSetRow, statefulSetRows, statefulSetSearchText, type StatefulSetRow } from './row';
import { workloadSections } from '../detail/useWorkloadSections';

// The StatefulSet definition, as the mock's `PRINTER.StatefulSet` has it (MOCK k8s-resource-definitions.js:759-763; ch17 K60.3): after the name, Status, Ready, Service and Age. The wide set (Images)
// and the Columns chooser's wait for the list page to have them. The mock keeps no tail on a StatefulSet's name: its Pods carry the ordinals, not it.

const identity = { group: 'apps', version: 'v1', resource: 'statefulsets' } as const;

/** The reader of the Pod template of a StatefulSet: the Containers tab reads it, and so does Forward port, which keeps what it read for each record, so that a template is read once. */
const readTemplate = templateReader();

export const statefulSetDefinition: KindDefinition<StatefulSetRow> = {
  identity,
  type: typeOf(identity),
  kind: 'StatefulSet',
  shortNames: ['sts'],
  namespaced: true,
  nouns: { one: 'StatefulSet', other: 'StatefulSets' },
  page: 'statefulsets',
  tile: { icon: 'list-ordered', tone: 'blue' },
  model: { row: statefulSetRow, rows: statefulSetRows, searchText: statefulSetSearchText, record: statefulSetRecord },
  reads: ['/spec/replicas', '/spec/serviceName', '/spec/updateStrategy/type', '/status/replicas', '/status/readyReplicas', '/status/availableReplicas', '/status/updatedReplicas'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 150 px holds the longest state word of the rule, `Partially ready`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 150, 'left', 'text'),
    column('ready', 'Ready', 'fixed', 59, 'right', 'ratio'),
    column('service', 'Service', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    rowMenu: (row) => logsRowMenu(statefulSetDefinition, row, statefulSetPodCounts),
    identity: { tail: () => 0 },
    filters: resourceFilters<StatefulSetRow>(statefulSetRecord, [
      {
        ...workloadStateFilter,
        paths: ['/spec/replicas', '/status/readyReplicas', '/status/availableReplicas', '/status/updatedReplicas', DELETION_PATH],
      },
      {
        id: 'strategy',
        label: 'Rollout strategy',
        visual: { icon: 'repeat', tone: 'blue' },
        description: 'Match how the StatefulSet replaces its Pods.',
        kind: 'choice',
        options: [
          { value: 'RollingUpdate', label: 'Rolling update' },
          { value: 'OnDelete', label: 'On delete' },
        ],
        paths: ['/spec/updateStrategy/type'],
        read: (_, body) => text(member(member(body.spec, 'updateStrategy'), 'type')),
      },
      {
        id: 'service',
        label: 'Governing Service',
        visual: { icon: 'network', tone: 'blue' },
        description: 'Match the exact name of the Service governing the StatefulSet.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/spec/serviceName'],
        read: (row) => row.service,
      },
      problemFilter<StatefulSetRow>(workloadRule, ['/spec/replicas', '/status/readyReplicas', '/status/availableReplicas', '/status/updatedReplicas']),
    ], { legacy: workloadStateLegacy }),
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
      display: ({ status }) => statusCell(status, 'The StatefulSet states no replica count.'),
    },
    {
      id: 'ready',
      sortValue: (row) => row.ready,
      display: ({ ready }) => watchedRatioCell(ready, 'The StatefulSet states no replica count.'),
    },
    {
      id: 'service',
      sortValue: (row) => row.service,
      display: ({ service }) =>
        service === undefined
          ? none('The StatefulSet names no governing Service.')
          : { kind: 'text', text: service },
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The StatefulSet has no creation time.'),
    },
  ],
  // The page of one StatefulSet (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'statefulset',
    identity: ['namespace', 'name'],
    overview: statefulSetOverview,
    podTemplate: readTemplate,
    secondaryTab: workloadPermissionsTab,
    hostDelete: true,
    // Logs reads the pods the StatefulSet controls, through the host's Logs tool: the page's own command, which a StatefulSet with no pod cannot press (`../../logs/workload`). Forward port forwards a port its Pod template declares to one of those pods (`../../forward/workload`).
    useSections: workloadSections('StatefulSet', workloadProblem({ kind: 'StatefulSet', row: statefulSetRow, wanted: replicasWanted, broken: (spec, status) => (count(member(status, 'readyReplicas')) ?? 0) < replicasWanted(spec), faults: () => undefined })),
    useSessions: workloadSessions({ kind: () => statefulSetDefinition, podCounts: statefulSetPodCounts, running: statefulSetPodCounts, template: readTemplate }),
  },
};
