import { workloadSessions } from '../../forward/workload';
import { workloadPermissionsTab } from '../../rbac/workloadTab';
import { DELETION_PATH } from '../leaving';
import { column, typeOf, type KindDefinition } from '../definition';
import { templateReader } from '../detail/template';
import { workloadProblem } from '../detail/workloadProblem';
import { ageCell, countCell, statusCell } from '../display';
import { count, member, text } from '../object';
import { resourceFilters } from '../resourceFilters';
import { daemonSetRule, problemFilter } from '../verdicts';
import { logsRowMenu } from '../rowActions';
import { LOGS_ROW_ACTIONS } from '../rowItems';
import { workloadStateFilter, workloadStateLegacy } from '../workload';

import { daemonSetOverview, daemonSetPodCounts } from './detail';
import { daemonSetRecord, daemonSetRow, daemonSetRows, daemonSetSearchText, type DaemonSetRow } from './row';
import { workloadSections } from '../detail/useWorkloadSections';

// The DaemonSet definition, as the mock's `PRINTER.DaemonSet` has it (MOCK k8s-resource-definitions.js:750-753; ch17 K60.3): after the name, Status, Desired, Ready, Up-to-date and Age. The wide set
// (Available, Current, Images) and the Columns chooser's (Node selector, ...) wait for the list page to have them. The mock keeps no tail on a DaemonSet's name: it is not generated.

const identity = { group: 'apps', version: 'v1', resource: 'daemonsets' } as const;

/** The reader of the Pod template of a DaemonSet: the Containers tab reads it, and so does Forward port, which keeps what it read for each record, so that a template is read once. */
const readTemplate = templateReader();

const NO_STATUS = 'The DaemonSet reports no status yet.';

export const daemonSetDefinition: KindDefinition<DaemonSetRow> = {
  identity,
  type: typeOf(identity),
  kind: 'DaemonSet',
  shortNames: ['ds'],
  namespaced: true,
  nouns: { one: 'DaemonSet', other: 'DaemonSets' },
  page: 'daemonsets',
  tile: { icon: 'server-cog', tone: 'blue' },
  model: { row: daemonSetRow, rows: daemonSetRows, searchText: daemonSetSearchText, record: daemonSetRecord },
  reads: ['/spec/updateStrategy/type', '/status/currentNumberScheduled', '/status/numberMisscheduled', '/status/desiredNumberScheduled', '/status/numberReady', '/status/updatedNumberScheduled', '/status/numberAvailable'],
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
    rowMenu: (row) => logsRowMenu(daemonSetDefinition, row, daemonSetPodCounts),
    rowActions: LOGS_ROW_ACTIONS,
    identity: { tail: () => 0 },
    filters: resourceFilters<DaemonSetRow>(daemonSetRecord, [
      {
        ...workloadStateFilter,
        paths: ['/status/desiredNumberScheduled', '/status/numberReady', '/status/numberAvailable', '/status/updatedNumberScheduled', DELETION_PATH],
      },
      {
        id: 'strategy',
        label: 'Rollout strategy',
        aliases: ['Strategy', 'Update strategy'],
        visual: { icon: 'repeat', tone: 'blue' },
        description: 'Match how the DaemonSet replaces its Pods.',
        kind: 'choice',
        options: [
          { value: 'RollingUpdate', label: 'Rolling update' },
          { value: 'OnDelete', label: 'On delete' },
        ],
        paths: ['/spec/updateStrategy/type'],
        read: (_, body) => text(member(member(body.spec, 'updateStrategy'), 'type')),
      },
      problemFilter<DaemonSetRow>(daemonSetRule, ['/status/desiredNumberScheduled', '/status/numberReady', '/status/numberAvailable', '/status/updatedNumberScheduled']),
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
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The DaemonSet has no creation time.'),
    },
  ],
  // The page of one DaemonSet (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'daemonset',
    identity: ['namespace', 'name'],
    overview: daemonSetOverview,
    podTemplate: readTemplate,
    secondaryTab: workloadPermissionsTab,
    hostDelete: true,
    // Logs reads the pods the DaemonSet controls, through the host's Logs tool: the page's own command, which a DaemonSet with no pod cannot press (`../../logs/workload`). Forward port forwards a port its Pod template declares to one of those pods
    // (`../../forward/workload`). A DaemonSet's status counts nodes and not pods, and none of its counts is of the pods that run: `numberReady` is of the ones that are ready, and the forwarder takes a pod that runs and is not ready too. So the pods it can
    // reach are the ones on the nodes that hold a pod of it, as Logs has them: the nodes it is meant to run on and the ones that run a pod it is not meant to have.
    useSections: workloadSections('DaemonSet', workloadProblem({
      kind: 'DaemonSet',
      row: daemonSetRow,
      wanted: (_spec, status) => count(member(status, 'desiredNumberScheduled')) ?? 0,
      broken: (_spec, status) => (count(member(status, 'numberReady')) ?? 0) < (count(member(status, 'desiredNumberScheduled')) ?? 0) || (count(member(status, 'numberUnavailable')) ?? 0) > 0,
      faults: () => undefined,
    })),
    useSessions: workloadSessions({ kind: () => daemonSetDefinition, podCounts: daemonSetPodCounts, running: daemonSetPodCounts, template: readTemplate }),
  },
};
