import { deploymentTabs } from '@omniviewdev/kubernetes-extension-points';

import { useRowCapabilities } from '../../extensions/capabilities';
import { deploymentMenu, deploymentPlacement } from '../../extensions/details';
import { rowMenu } from '../../extensions/row';
import { workloadLogs } from '../../logs/workload/command';
import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, statusCell, watchedRatioCell } from '../display';

import { deploymentCommands, deploymentOverview, deploymentPodCounts } from './detail';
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

export const deploymentDefinition: KindDefinition<DeploymentRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Deployment',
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
    identity: { tail: () => 0 },
    // The kind's own split of its state words (MOCK `bar`): Scaled to zero and Paused are in All and in no filter.
    quickFilters: [
      {
        id: 'available',
        label: 'Available',
        tone: 'success',
        test: (row) => row.status?.word === 'Available',
      },
      {
        id: 'progressing',
        label: 'Progressing',
        tone: 'info',
        test: (row) => row.status?.word === 'Progressing',
      },
      {
        id: 'partial',
        label: 'Partially ready',
        tone: 'warning',
        test: (row) => row.status?.word === 'Partially ready',
      },
      {
        id: 'unavailable',
        label: 'Unavailable',
        tone: 'error',
        test: (row) => row.status?.word === 'Unavailable',
      },
    ],
    // The menu of a Deployment's row: the `deployment-actions` point and the facts of the row's own Deployment, made when the row's menu opens from the record the row came from (`rowMenu`: located the way its page locates it, so a row and the page say the same of the same Deployment).
    rowOutlet: (row) => rowMenu(deploymentRecord(row), row, deploymentDefinition, deploymentMenu),
    useRowFacts: useRowCapabilities,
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
      display: ({ createdAt }, now) =>
        ageCell(createdAt, now, 'The Deployment has no creation time.'),
    },
  ],
  // The page of one Deployment (`./detail.ts`), drawn by the generic detail page. It places the tabs of `deployment-tabs` and the menu of its header (`deployment-actions`), and says the tabs ahead of its data (`tabPoints`), which is also what lets a row's menu open one of them.
  detail: {
    page: 'deployment',
    identity: ['namespace', 'name'],
    overview: deploymentOverview,
    commands: deploymentCommands,
    // Logs reads the pods the Deployment controls, through the host's Logs tool: the page's own command, which a Deployment with no pod cannot press (`../../logs/workload`).
    useActions: (input) => workloadLogs(deploymentDefinition, deploymentPodCounts, input),
    placeExtensions: deploymentPlacement,
    tabPoints: [deploymentTabs.id],
  },
};
