import { podTabs } from '@omniviewdev/kubernetes-extension-points';

import { useRowCapabilities } from '../../extensions/capabilities';
import { podMenu } from '../../extensions/pod';
import { rowMenu } from '../../extensions/row';
import { podReferences } from '../../metrics/bounds';
import { column, typeOf, type KindDefinition, type KindDetail } from '../definition';
import { ageCell, countCell, none, ratioCell, refCell, statusCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';
import { problemFilter, podRule } from '../verdicts';
import { podRowMenu } from '../rowActions';
import { POD_ROW_ACTIONS } from '../rowItems';

import { podRecord, podRow, podRows, podSearchText, type PodRow } from './row';

// The Pod definition: the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4; MOCK k8s-resource-definitions.js:1053-1086) with the Pods columns of PRINTER.Pod
// (:737-742). The generic list page and the data hook read it; they know no Pod rule of their own.

const identity = { group: '', version: 'v1', resource: 'pods' } as const;

const stateOptions = [
  { value: 'running', label: 'Running', visual: { role: 'running' }, description: 'Pods with Running status.' },
  { value: 'pending', label: 'Pending', visual: { role: 'progress', queued: true }, description: 'Pods waiting to start or in transition.' },
  { value: 'failed', label: 'Failed', visual: { role: 'error' }, description: 'Pods whose status reports a failure.' },
  { value: 'completed', label: 'Completed', visual: { role: 'healthy' }, description: 'Pods with Completed or Succeeded status.' },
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
      label: 'Status',
      aliases: ['State', 'Phase'],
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
      aliases: ['Host', 'Scheduled on'],
      visual: { icon: 'server', tone: 'blue' },
      description: 'Match the exact name of the node the Pod is scheduled to.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/spec/nodeName'],
      read: (row) => row.node,
    },
    {
      id: 'controlled-by',
      label: 'Controlled by',
      aliases: ['Owner', 'ReplicaSet', 'Job', 'DaemonSet', 'StatefulSet'],
      visual: { icon: 'layers', tone: 'orange' },
      description: 'Match the controller that owns the Pod, written as Kind/name.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/metadata/ownerReferences'],
      read: (row) => row.controlledBy,
    },
    {
      id: 'qos',
      label: 'QoS class',
      aliases: ['QoS', 'Quality of service'],
      visual: { icon: 'gauge', tone: 'teal' },
      description: 'Match the quality-of-service class Kubernetes assigned to the Pod.',
      kind: 'choice',
      options: [
        { value: 'Guaranteed', label: 'Guaranteed' },
        { value: 'Burstable', label: 'Burstable' },
        { value: 'BestEffort', label: 'BestEffort' },
      ],
      paths: ['/status/qosClass'],
      read: (row) => row.qos,
    },
    {
      id: 'ip',
      label: 'Pod IP',
      aliases: ['IP', 'Address'],
      visual: { icon: 'network', tone: 'blue' },
      description: 'Match the exact IP address of the Pod.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/status/podIP', '/status/podIPs'],
      read: (row) => row.ip,
    },
    problemFilter<PodRow>(podRule, statePaths),
    // The word the Pods by state of the overview counts a Pod under.
    { id: 'reason', label: 'Status reason', aliases: ['Reason'], visual: { icon: 'activity', tone: 'purple' }, description: 'Match the exact status word of the Pod.', kind: 'string', suggest: 'observed', paths: statePaths, read: ({ status }) => status?.word ?? 'Unknown' },
  ],
  {
    primary: 'state',
    pinned: ['state', 'node'],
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
  shortNames: ['po'],
  namespaced: true,
  nouns: { one: 'Pod', other: 'Pods' },
  page: 'pods',
  tile: { icon: 'box', tone: 'blue' },
  model: { row: podRow, rows: podRows, searchText: podSearchText, record: podRecord },
  reads: [
    ...statePaths,
    '/metadata/ownerReferences',
    '/spec/nodeName',
    '/spec/serviceAccountName',
    '/spec/containers/*/name',
    '/spec/resources',
    '/spec/containers/*/resources',
    '/spec/initContainers/*/resources',
    '/status/qosClass',
    '/status/podIP',
    '/status/podIPs/*/ip',
    '/status/initContainerStatuses/*/ready',
    '/status/initContainerStatuses/*/restartCount',
    '/status/initContainerStatuses/*/state/running',
    '/status/containerStatuses/*/name',
    '/status/containerStatuses/*/started',
    '/status/containerStatuses/*/restartCount',
    // Logs, Shell and Debug of a row's menu.
    '/spec/hostPID',
    '/spec/hostNetwork',
    '/spec/ephemeralContainers/*/name',
    '/status/containerStatuses/*/containerID',
    '/status/containerStatuses/*/lastState/terminated/exitCode',
    '/status/initContainerStatuses/*/lastState/terminated/exitCode',
    '/status/ephemeralContainerStatuses/*/name',
    '/status/ephemeralContainerStatuses/*/state/running',
    '/status/ephemeralContainerStatuses/*/state/waiting/reason',
    '/status/ephemeralContainerStatuses/*/state/terminated/reason',
    '/status/ephemeralContainerStatuses/*/state/terminated/signal',
    '/status/ephemeralContainerStatuses/*/state/terminated/exitCode',
    '/status/ephemeralContainerStatuses/*/lastState/terminated/exitCode',
  ],
  metrics: { before: 'age', references: (row, resource) => podReferences(podRecord(row), resource) },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('ready', 'Ready', 'fixed', 59, 'right', 'ratio'),
    column('status', 'Status', 'fixed', 157, 'left', 'text'),
    column('restarts', 'Restarts', 'fixed', 72, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
    // Shown by the Columns chooser: CPU and Memory take its room, so that they are whole in a 1280 px window and Age stays on screen.
    column('node', 'Node', 'fixed', 180, 'left', 'text', { defaultHidden: true }),
    column('ip', 'IP', 'fixed', 144, 'left', 'text', { defaultHidden: true }),
    column('containers', 'Containers', 'flex', 128, 'left', 'text', { defaultHidden: true }),
    column('controlledBy', 'Controlled By', 'flex', 136, 'left', 'text', { defaultHidden: true }),
    column('qos', 'QoS', 'fixed', 92, 'left', 'text', { defaultHidden: true }),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    // Logs and Shell of the Pod, as its page opens them (`../rowActions.tsx`).
    rowMenu: (row) => podRowMenu(podDefinition, row),
    rowActions: POD_ROW_ACTIONS,
    identity: { tail: (row) => row.nameTail },
    filters,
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
      display: ({ createdAt }) => ageCell(createdAt, 'The Pod has no creation time.'),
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
      display: ({ controller, controlledBy, namespace }, resolve) =>
        refCell(
          controller && { ...controller, namespace },
          controlledBy,
          'The Pod has no controlling owner.',
          resolve,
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
