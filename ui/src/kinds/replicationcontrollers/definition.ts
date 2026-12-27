import { column, typeOf, type KindDefinition } from '../definition';
import { DELETION_PATH } from '../leaving';
import { ageCell, countCell, namesCell, statusCell } from '../display';
import { resourceFilters } from '../resourceFilters';
import { replicaSetStateOptions, workloadStateFilter } from '../workload';

import { replicationControllerOverview } from './detail';
import { replicationControllerRecord, replicationControllerRow, replicationControllerRows, replicationControllerSearchText, type ReplicationControllerRow } from './row';

// The ReplicationController definition, as the mock's `PRINTER.ReplicationController` has it: after the name, Status, Desired, Current, Ready and Age, with the Available count the first UI showed. Its containers,
// images, selector and conditions are in the Columns chooser (kubectl prints the first three wide).

const identity = { group: '', version: 'v1', resource: 'replicationcontrollers' } as const;

const NO_COUNT = 'The ReplicationController states no replica count.';

export const replicationControllerDefinition: KindDefinition<ReplicationControllerRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ReplicationController',
  shortNames: ['rc'],
  namespaced: true,
  nouns: { one: 'ReplicationController', other: 'ReplicationControllers' },
  page: 'replicationcontrollers',
  tile: { icon: 'repeat', tone: 'blue' },
  model: { row: replicationControllerRow, rows: replicationControllerRows, searchText: replicationControllerSearchText, record: replicationControllerRecord },
  reads: [
    '/spec/replicas',
    '/spec/selector',
    '/spec/template/spec/containers/*/name',
    '/spec/template/spec/containers/*/image',
    '/status/replicas',
    '/status/readyReplicas',
    '/status/availableReplicas',
    '/status/conditions/*/type',
    '/status/conditions/*/status',
  ],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('status', 'Status', 'fixed', 150, 'left', 'text'),
    column('desired', 'Desired', 'fixed', 68, 'right', 'number'),
    column('current', 'Current', 'fixed', 67, 'right', 'number'),
    column('ready', 'Ready', 'fixed', 59, 'right', 'number'),
    column('available', 'Available replicas', 'fixed', 132, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
    column('containers', 'Containers', 'flex', 96, 'left', 'text', { defaultHidden: true }),
    column('images', 'Images', 'flex', 120, 'left', 'text', { defaultHidden: true }),
    column('selector', 'Selector', 'flex', 120, 'left', 'text', { defaultHidden: true }),
    column('conditions', 'Conditions', 'flex', 120, 'left', 'text', { defaultHidden: true }),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters<ReplicationControllerRow>(replicationControllerRecord, [
      {
        ...workloadStateFilter,
        options: replicaSetStateOptions,
        paths: ['/spec/replicas', '/status/readyReplicas', '/status/availableReplicas', DELETION_PATH],
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'status', sortValue: (row) => row.status?.word, display: ({ status }) => statusCell(status, NO_COUNT) },
    { id: 'desired', sortValue: (row) => row.desired, display: ({ desired }) => countCell(desired, NO_COUNT) },
    { id: 'current', sortValue: (row) => row.current, display: ({ current }) => countCell(current, NO_COUNT) },
    { id: 'ready', sortValue: (row) => row.ready, display: ({ ready }) => countCell(ready, NO_COUNT) },
    { id: 'available', sortValue: (row) => row.available, display: ({ available }) => countCell(available, NO_COUNT) },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The ReplicationController has no creation time.') },
    { id: 'containers', sortValue: (row) => row.containers?.join(', '), display: ({ containers }) => namesCell(containers, 3, 'The template lists no containers.') },
    { id: 'images', sortValue: (row) => row.images?.join(', '), display: ({ images }) => namesCell(images, 2, 'The template names no images.') },
    { id: 'selector', sortValue: (row) => row.selector?.join(', '), display: ({ selector }) => namesCell(selector, 2, 'The controller states no selector.', true) },
    { id: 'conditions', sortValue: (row) => row.conditions?.join(', '), display: ({ conditions }) => namesCell(conditions, 3, 'The controller reports no conditions.') },
  ],
  detail: {
    page: 'replicationcontroller',
    identity: ['namespace', 'name'],
    overview: replicationControllerOverview,
    hostDelete: true,
  },
};
