import { workloadLogs } from '../../logs/workload/command';
import { column, typeOf, type KindDefinition } from '../definition';
import { templateReader } from '../detail/template';
import { ageCell, countCell, statusCell } from '../display';
import { resourceFilters } from '../resourceFilters';
import { workloadStateFilter, workloadStateLegacy } from '../workload';

import { daemonSetCommands, daemonSetOverview, daemonSetPodCounts } from './detail';
import { daemonSetRecord, daemonSetRow, daemonSetRows, daemonSetSearchText, type DaemonSetRow } from './row';

// The DaemonSet definition, as the mock's `PRINTER.DaemonSet` has it (MOCK k8s-resource-definitions.js:750-753; ch17 K60.3): after the name, Status, Desired, Ready, Up-to-date and Age. The wide set
// (Available, Current, Images) and the Columns chooser's (Node selector, ...) wait for the list page to have them. The mock keeps no tail on a DaemonSet's name: it is not generated.

const identity = { group: 'apps', version: 'v1', resource: 'daemonsets' } as const;

const NO_STATUS = 'The DaemonSet reports no status yet.';

export const daemonSetDefinition: KindDefinition<DaemonSetRow> = {
  identity,
  type: typeOf(identity),
  kind: 'DaemonSet',
  namespaced: true,
  nouns: { one: 'DaemonSet', other: 'DaemonSets' },
  page: 'daemonsets',
  tile: { icon: 'server-cog', tone: 'blue' },
  model: { row: daemonSetRow, rows: daemonSetRows, searchText: daemonSetSearchText, record: daemonSetRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 150 px holds the longest state word of the rule, `Partially ready`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 150, 'left', 'text'),
    column('desired', 'Desired', 'fixed', 68, 'right', 'number'),
    column('ready', 'Ready', 'fixed', 59, 'right', 'number'),
    column('updated', 'Up-to-date', 'fixed', 90, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters<DaemonSetRow>(daemonSetRecord, [
      {
        ...workloadStateFilter,
        paths: ['/status/desiredNumberScheduled', '/status/numberReady', '/status/numberAvailable', '/status/updatedNumberScheduled'],
      },
      {
        id: 'strategy',
        label: 'Rollout strategy',
        visual: { icon: 'repeat', tone: 'blue' },
        description: 'Match how the DaemonSet replaces its Pods.',
        kind: 'choice',
        options: [
          { value: 'RollingUpdate', label: 'Rolling update' },
          { value: 'OnDelete', label: 'On delete' },
        ],
        paths: ['/spec/updateStrategy/type'],
        read: (_, body) => {
          const spec = body.value.spec;
          const strategy = spec?.kind === 'map' ? spec.value.updateStrategy : undefined;
          const type = strategy?.kind === 'map' ? strategy.value.type : undefined;
          return type?.kind === 'string' ? type.value : undefined;
        },
      },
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
      display: ({ status }) => statusCell(status, NO_STATUS),
    },
    {
      id: 'desired',
      sortValue: (row) => row.desired,
      display: ({ desired }) => countCell(desired, NO_STATUS),
    },
    {
      id: 'ready',
      sortValue: (row) => row.ready,
      display: ({ ready }) => countCell(ready, NO_STATUS),
    },
    {
      id: 'updated',
      sortValue: (row) => row.updated,
      display: ({ updated }) => countCell(updated, NO_STATUS),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }, now) =>
        ageCell(createdAt, now, 'The DaemonSet has no creation time.'),
    },
  ],
  // The page of one DaemonSet (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'daemonset',
    identity: ['namespace', 'name'],
    overview: daemonSetOverview,
    podTemplate: templateReader(),
    commands: daemonSetCommands,
    // Logs reads the pods the DaemonSet controls, through the host's Logs tool: the page's own command, which a DaemonSet with no pod cannot press (`../../logs/workload`).
    useActions: (input) => workloadLogs(daemonSetDefinition, daemonSetPodCounts, input),
  },
};
