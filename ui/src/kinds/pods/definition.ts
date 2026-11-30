import { podTabs } from '@omniviewdev/kubernetes-extension-points';

import { capabilitiesOf, useRowCapabilities } from '../../extensions/capabilities';
import { locateObject } from '../../extensions/object';
import { podMenu } from '../../extensions/pod';
import { column, typeOf, type KindDefinition, type KindDetail } from '../definition';
import { ageCell, countCell, none, ratioCell, statusCell, textCell } from '../display';

import { podRecord, podRow, podRows, podSearchText, type PodRow } from './row';

// The Pod definition: the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4; MOCK k8s-resource-definitions.js:1053-1086) with the Pods columns of PRINTER.Pod
// (:737-742). The generic list page and the data hook read it; they know no Pod rule of their own. CPU and Memory are not here (tier B, plan 1.2).

const identity = { group: '', version: 'v1', resource: 'pods' } as const;

/**
 * The menu of a Pod's row: the `pod-actions` point and the facts of the row's own Pod, made when the row's menu opens from the record the row came from. The Pod is located the way its page locates it (the row's own identity,
 * in the connection the list is read in), so a row and the page say the same of the same Pod; a row that is not a Pod of a record (made by hand, or whose record does not say what the row says) has no menu to add to.
 */
function podRowOutlet(row: PodRow) {
  const record = podRecord(row);
  const object =
    record === undefined
      ? undefined
      : locateObject(
          record,
          record.route.connection,
          row.namespace,
          row.name,
          podDefinition.type,
          podDefinition.kind,
        );
  return object === undefined
    ? undefined
    : podMenu(object, capabilitiesOf(object.record.route.connection));
}

export const podDefinition: KindDefinition<PodRow> & { readonly detail: KindDetail } = {
  identity,
  type: typeOf(identity),
  kind: 'Pod',
  namespaced: true,
  nouns: { one: 'Pod', other: 'Pods' },
  page: 'pods',
  tile: { icon: 'box', tone: 'blue' },
  model: { row: podRow, rows: podRows, searchText: podSearchText, record: podRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('ready', 'Ready', 'fixed', 59, 'right', 'ratio'),
    column('status', 'Status', 'fixed', 157, 'left', 'text'),
    column('restarts', 'Restarts', 'fixed', 72, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
    column('node', 'Node', 'fixed', 180, 'left', 'text'),
    column('ip', 'IP', 'fixed', 144, 'left', 'text'),
    column('containers', 'Containers', 'flex', 128, 'left', 'text'),
    column('controlledBy', 'Controlled By', 'flex', 136, 'left', 'text'),
    column('qos', 'QoS', 'fixed', 92, 'left', 'text'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: (row) => row.nameTail },
    // Counted over the rows after search and facets, before the chosen filter (plan 1.3). Running is the word, Pending and Failed are roles.
    quickFilters: [
      {
        id: 'running',
        label: 'Running',
        tone: 'success',
        test: (row) => row.status?.word === 'Running',
      },
      {
        id: 'pending',
        label: 'Pending',
        tone: 'warning',
        test: (row) => row.status?.role === 'progress',
      },
      { id: 'failed', label: 'Failed', tone: 'error', test: (row) => row.status?.role === 'error' },
      {
        id: 'completed',
        label: 'Completed',
        tone: 'muted',
        test: (row) => row.status?.word === 'Completed' || row.status?.word === 'Succeeded',
      },
    ],
    facets: [{ id: 'node', label: 'Node', all: 'All nodes', value: (row) => row.node }],
    rowOutlet: podRowOutlet,
    useRowFacts: useRowCapabilities,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'ready',
      sortValue: (row) => row.ready,
      display: ({ ready }) => ratioCell(ready, 'The Pod lists no containers.'),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, 'The Pod reports no phase.'),
    },
    {
      id: 'restarts',
      sortValue: (row) => row.restarts,
      display: ({ restarts }) =>
        countCell(restarts, 'No container has reported a restart count yet.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }, now) => ageCell(createdAt, now, 'The Pod has no creation time.'),
    },
    {
      id: 'node',
      sortValue: (row) => row.node,
      display: ({ node }) =>
        node === undefined ? none('Not scheduled to a node yet.') : { kind: 'text', text: node },
    },
    {
      id: 'ip',
      sortValue: (row) => row.ip,
      display: ({ ip }) =>
        ip === undefined
          ? none('No address assigned yet.')
          : { kind: 'text', text: ip, mono: true },
    },
    {
      id: 'containers',
      sortValue: (row) => row.containers?.text,
      display: ({ containers }) =>
        containers === undefined
          ? none('The Pod lists no named containers.')
          : { kind: 'text', ...containers },
    },
    {
      id: 'controlledBy',
      sortValue: (row) => row.controlledBy,
      display: ({ controlledBy }) => textCell(controlledBy, 'The Pod has no controlling owner.'),
    },
    {
      id: 'qos',
      sortValue: (row) => row.qos,
      display: ({ qos }) => textCell(qos, 'The Pod reports no QoS class.'),
    },
  ],
  // The Pod's page (`ui/src/pod/`), which is the plugin's own and not the generic one: it has no overview here. A row with no namespace has no identity to open. The page places the tabs of `pod-tabs` and says so ahead of its data, which
  // is also what lets a row's menu open one of them (`../list.tsx`, `rowDetail`).
  detail: { page: 'pod', identity: ['namespace', 'name'], tabPoints: [podTabs.id] },
};
