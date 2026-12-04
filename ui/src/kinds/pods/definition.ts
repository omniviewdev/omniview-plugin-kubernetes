import { podTabs } from '@omniviewdev/kubernetes-extension-points';

import { useRowCapabilities } from '../../extensions/capabilities';
import { podMenu } from '../../extensions/pod';
import { rowMenu } from '../../extensions/row';
import { column, typeOf, type KindDefinition, type KindDetail } from '../definition';
import { ageCell, countCell, none, ratioCell, refCell, statusCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { podRecord, podRow, podRows, podSearchText, type PodRow } from './row';

// The Pod definition: the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4; MOCK k8s-resource-definitions.js:1053-1086) with the Pods columns of PRINTER.Pod
// (:737-742). The generic list page and the data hook read it; they know no Pod rule of their own. CPU and Memory are not here (tier B, plan 1.2).

const identity = { group: '', version: 'v1', resource: 'pods' } as const;

const stateOptions = [
  { value: 'running', label: 'Running', visual: { role: 'running' }, description: 'Pods with Running status.' },
  { value: 'pending', label: 'Pending', visual: { role: 'progress', queued: true }, description: 'Pods waiting to start or in transition.' },
  { value: 'failed', label: 'Failed', visual: { role: 'error' }, description: 'Pods whose status reports a failure.' },
  { value: 'completed', label: 'Completed', visual: { role: 'healthy' }, description: 'Pods with Completed or Succeeded status.' },
] as const;

const phaseFacet = { field: 'phase', representation: 'kubernetes.pod-phase.v1', path: ['status', 'phase'] } as const;

const phaseOptions = [
  { value: 'Pending', label: 'Pending', visual: { role: 'progress', queued: true } },
  { value: 'Running', label: 'Running', visual: { role: 'running' } },
  { value: 'Succeeded', label: 'Succeeded', visual: { role: 'healthy' } },
  { value: 'Failed', label: 'Failed', visual: { role: 'error' } },
  { value: 'Unknown', label: 'Unknown' },
] as const;

// The JSON pointers needed to compute the displayed State. `*` matches a list index.
const statePaths = [
  '/metadata/deletionTimestamp',
  '/spec/initContainers/*/name',
  '/spec/initContainers/*/restartPolicy',
  '/status/phase',
  '/status/reason',
  '/status/conditions/*/type',
  '/status/conditions/*/reason',
  '/status/conditions/*/status',
  '/status/initContainerStatuses/*/name',
  '/status/initContainerStatuses/*/started',
  '/status/initContainerStatuses/*/state/waiting/reason',
  '/status/initContainerStatuses/*/state/terminated/reason',
  '/status/initContainerStatuses/*/state/terminated/signal',
  '/status/initContainerStatuses/*/state/terminated/exitCode',
  '/status/containerStatuses/*/ready',
  '/status/containerStatuses/*/state/running',
  '/status/containerStatuses/*/state/waiting/reason',
  '/status/containerStatuses/*/state/terminated/reason',
  '/status/containerStatuses/*/state/terminated/signal',
  '/status/containerStatuses/*/state/terminated/exitCode',
];

const filters = resourceFilters(
  podRecord,
  [
    {
      id: 'state',
      label: 'State',
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the status shown for the Pod, including waiting and failure reasons.',
      kind: 'choice',
      options: stateOptions,
      paths: statePaths,
      read: ({ status }) => {
        if (status?.word === 'Running') return 'running';
        if (status?.role === 'progress') return 'pending';
        if (status?.role === 'error') return 'failed';
        if (status?.word === 'Completed' || status?.word === 'Succeeded') return 'completed';
        return undefined;
      },
    },
    {
      id: 'node',
      label: 'Node',
      visual: { icon: 'server', tone: 'blue' },
      description: 'Match the exact name of the node the Pod is scheduled to.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/spec/nodeName'],
      read: (row) => row.node,
    },
  ],
  {
    primary: 'state',
    legacy: {
      running: { field: 'state', value: 'running' },
      pending: { field: 'state', value: 'pending' },
      failed: { field: 'state', value: 'failed' },
      completed: { field: 'state', value: 'completed' },
    },
  },
);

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
    filters: {
      ...filters,
      fields: [...filters.fields, {
        id: phaseFacet.field,
        label: 'Phase',
        visual: { icon: 'clock', tone: 'pink' },
        description: 'Match the raw Pod phase in a snapshot. A terminating Pod can still have phase Running.',
        kind: 'provider-choice',
        options: phaseOptions,
      }],
      pinned: ['state', phaseFacet.field, 'node', 'labels', 'annotations'],
    },
    providerFacet: phaseFacet,
    // The menu of a Pod's row: the `pod-actions` point and the facts of the row's own Pod, made when the row's menu opens from the record the row came from (`rowMenu`: the Pod is located the way its page locates it, so a row and the page say the same of the same Pod).
    rowOutlet: (row) => rowMenu(podRecord(row), row, podDefinition, podMenu),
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
      display: ({ controller, controlledBy, namespace }) =>
        refCell(
          controller && { ...controller, namespace },
          controlledBy,
          'The Pod has no controlling owner.',
        ),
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
