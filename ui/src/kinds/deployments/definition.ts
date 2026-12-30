
import { workloadSessions } from '../../forward/workload';
import { workloadPermissionsTab } from '../../rbac/workloadTab';
import { DELETION_PATH } from '../leaving';
import { column, typeOf, type KindDefinition } from '../definition';
import { templateReader } from '../detail/template';
import { replicasWanted, workloadProblem } from '../detail/workloadProblem';
import { ageCell, countCell, statusCell, watchedRatioCell } from '../display';
import { count, member, text } from '../object';
import { resourceFilters } from '../resourceFilters';
import { problemFilter, workloadRule } from '../verdicts';
import { logsRowMenu } from '../rowActions';
import { LOGS_ROW_ACTIONS } from '../rowItems';
import { pausedStateOption, workloadStateFilter } from '../workload';

import { deploymentFaults, deploymentOverview, deploymentPodCounts } from './detail';
import { workloadSections } from '../detail/useWorkloadSections';
import {
  deploymentRecord,
  deploymentRow,
  deploymentRows,
  deploymentSearchText,
  type DeploymentRow,
} from './row';

// The Deployment definition, as the mock's `PRINTER.Deployment` has it (MOCK k8s-resource-definitions.js:745-749; ch17 K60.3): after the name, Status, Ready, Up-to-date and Age. The wide set
// (Available, Images) and the Columns chooser's (Containers, Selector, Strategy, ...) wait for the list page to have them. The mock keeps no tail on a Deployment's name: it is not generated.

const identity = { group: 'apps', version: 'v1', resource: 'deployments' } as const;

/** The reader of the Pod template of a Deployment: the Containers tab reads it, and so does Forward port, which keeps what it read for each record, so that a template is read once. */
const readTemplate = templateReader();

export const deploymentDefinition: KindDefinition<DeploymentRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Deployment',
  shortNames: ['deploy'],
  namespaced: true,
  nouns: { one: 'Deployment', other: 'Deployments' },
  page: 'deployments',
  tile: { icon: 'rocket', tone: 'blue' },
  model: {
    row: deploymentRow,
    rows: deploymentRows,
    searchText: deploymentSearchText,
    record: deploymentRecord,
  },
  reads: [
    '/spec/selector',
    '/spec/replicas',
    '/spec/paused',
    '/spec/strategy/type',
    '/status/observedGeneration',
    '/status/replicas',
    '/status/readyReplicas',
    '/status/availableReplicas',
    '/status/updatedReplicas',
  ],
  severalConnections: true,
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 150 px holds the longest state word of the rule, `Partially ready`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 150, 'left', 'text'),
    column('ready', 'Ready', 'fixed', 59, 'right', 'ratio'),
    column('updated', 'Up-to-date', 'fixed', 90, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    rowMenu: (row) => logsRowMenu(deploymentDefinition, row, deploymentPodCounts),
    rowActions: LOGS_ROW_ACTIONS,
    identity: { tail: () => 0 },
    filters: resourceFilters<DeploymentRow>(deploymentRecord, [
      {
        ...workloadStateFilter,
        options: [...workloadStateFilter.options, pausedStateOption],
        paths: ['/spec/replicas', '/spec/paused', '/status/readyReplicas', '/status/availableReplicas', '/status/updatedReplicas', DELETION_PATH],
      },
      {
        id: 'strategy',
        label: 'Rollout strategy',
        aliases: ['Strategy', 'Update strategy'],
        visual: { icon: 'repeat', tone: 'blue' },
        kind: 'choice',
        options: [
          { value: 'RollingUpdate', label: 'Rolling update' },
          { value: 'Recreate', label: 'Recreate' },
        ],
        paths: ['/spec/strategy/type'],
        read: (_, body) => text(member(member(body.spec, 'strategy'), 'type')),
      },
      problemFilter<DeploymentRow>(workloadRule, ['/spec/replicas', '/status/readyReplicas', '/status/availableReplicas', '/status/updatedReplicas']),
    ]),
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
      display: ({ status }) => statusCell(status, 'The Deployment states no replica count.'),
    },
    {
      id: 'ready',
      sortValue: (row) => row.ready,
      display: ({ ready }) => watchedRatioCell(ready, 'The Deployment states no replica count.'),
    },
    {
      id: 'updated',
      sortValue: (row) => row.updated,
      display: ({ updated }) => countCell(updated, 'The Deployment states no replica count.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The Deployment has no creation time.'),
    },
  ],
  // The page of one Deployment (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'deployment',
    identity: ['namespace', 'name'],
    overview: deploymentOverview,
    podTemplate: readTemplate,
    secondaryTab: workloadPermissionsTab,
    hostDelete: true,
    // Logs reads the pods the Deployment controls, through the host's Logs tool: the page's own command, which a Deployment with no pod cannot press (`../../logs/workload`). Forward port forwards a port its Pod template declares to one of those pods (`../../forward/workload`).
    useSections: workloadSections('Deployment', workloadProblem({
      kind: 'Deployment',
      row: deploymentRow,
      wanted: replicasWanted,
      // Also a rollout that is stuck beside old Pods that are ready.
      broken: (spec, status) => (count(member(status, 'readyReplicas')) ?? 0) < replicasWanted(spec) || (count(member(status, 'unavailableReplicas')) ?? 0) > 0,
      faults: deploymentFaults,
    })),
    useSessions: workloadSessions({ kind: () => deploymentDefinition, podCounts: deploymentPodCounts, running: deploymentPodCounts, template: readTemplate }),
  },
};
