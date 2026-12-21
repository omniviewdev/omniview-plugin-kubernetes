import { workloadSessions } from '../../forward/workload';
import { workloadPermissionsTab } from '../../rbac/workloadTab';
import { column, typeOf, type KindDefinition } from '../definition';
import { templateReader } from '../detail/template';
import { ageCell, countCell, statusCell } from '../display';
import { resourceFilters } from '../resourceFilters';
import { replicaSetStateOptions, workloadStateFilter } from '../workload';

import { replicaSetOverview, replicaSetPodCounts } from './detail';
import { replicaSetRecord, replicaSetRow, replicaSetRows, replicaSetSearchText, type ReplicaSetRow } from './row';

// The ReplicaSet definition, as the mock's `PRINTER.ReplicaSet` has it (MOCK k8s-resource-definitions.js:754-757; ch17 K60.3): after the name, Status, Desired, Current, Ready and Age. The wide
// set (Images) and the Columns chooser's (Containers, Owner, ...) wait for the list page to have them. A ReplicaSet's name is generated (the hash of its Deployment's template), so the end
// of it stays whole when it is cut.

const identity = { group: 'apps', version: 'v1', resource: 'replicasets' } as const;

/** The reader of the Pod template of a ReplicaSet: the Containers tab reads it, and so does Forward port, which keeps what it read for each record, so that a template is read once. */
const readTemplate = templateReader();

const NO_COUNT = 'The ReplicaSet states no replica count.';

export const replicaSetDefinition: KindDefinition<ReplicaSetRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ReplicaSet',
  shortNames: ['rs'],
  namespaced: true,
  nouns: { one: 'ReplicaSet', other: 'ReplicaSets' },
  page: 'replicasets',
  tile: { icon: 'copy', tone: 'blue' },
  model: { row: replicaSetRow, rows: replicaSetRows, searchText: replicaSetSearchText, record: replicaSetRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 150 px holds the longest state word of the rule, `Partially ready`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 150, 'left', 'text'),
    column('desired', 'Desired', 'fixed', 68, 'right', 'number'),
    column('current', 'Current', 'fixed', 67, 'right', 'number'),
    column('ready', 'Ready', 'fixed', 59, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: (row) => row.nameTail },
    filters: resourceFilters<ReplicaSetRow>(replicaSetRecord, [
      {
        ...workloadStateFilter,
        options: replicaSetStateOptions,
        paths: ['/spec/replicas', '/status/readyReplicas', '/status/availableReplicas'],
      },
      {
        id: 'controller',
        label: 'Controller',
        visual: { icon: 'waypoints', tone: 'blue' },
        description: 'Match the exact name of the owner controlling the ReplicaSet.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/metadata/ownerReferences/*/controller', '/metadata/ownerReferences/*/kind', '/metadata/ownerReferences/*/name'],
        read: (_, body) => {
          const metadata = body.value.metadata;
          const owners = metadata?.kind === 'map' ? metadata.value.ownerReferences : undefined;
          if (owners?.kind !== 'list') return undefined;
          for (const owner of owners.value) {
            if (owner.kind !== 'map') continue;
            const controller = owner.value.controller;
            if (controller?.kind !== 'bool' || !controller.value) continue;
            const kind = owner.value.kind;
            if (kind?.kind !== 'string' || kind.value === '') return undefined;
            // Do not read names from credentials or principal references.
            switch (kind.value) {
              case 'Secret':
              case 'User':
              case 'Group':
              case 'ServiceAccount':
                return null;
            }
            const name = owner.value.name;
            return name?.kind === 'string' && name.value !== '' ? name.value : undefined;
          }
          return undefined;
        },
      },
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
      display: ({ status }) => statusCell(status, NO_COUNT),
    },
    {
      id: 'desired',
      sortValue: (row) => row.desired,
      display: ({ desired }) => countCell(desired, NO_COUNT),
    },
    {
      id: 'current',
      sortValue: (row) => row.current,
      display: ({ current }) => countCell(current, NO_COUNT),
    },
    {
      id: 'ready',
      sortValue: (row) => row.ready,
      display: ({ ready }) => countCell(ready, NO_COUNT),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The ReplicaSet has no creation time.'),
    },
  ],
  // The page of one ReplicaSet (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'replicaset',
    identity: ['namespace', 'name'],
    overview: replicaSetOverview,
    podTemplate: readTemplate,
    secondaryTab: workloadPermissionsTab,
    hostDelete: true,
    // Logs reads the pods the ReplicaSet controls, through the host's Logs tool: the page's own command, which a ReplicaSet with no pod cannot press (`../../logs/workload`). Forward port forwards a port its Pod template declares to one of those pods (`../../forward/workload`).
    useSessions: workloadSessions({ kind: () => replicaSetDefinition, primaryLogs: true, podCounts: replicaSetPodCounts, running: replicaSetPodCounts, template: readTemplate }),
  },
};
