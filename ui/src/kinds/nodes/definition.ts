import type { Cell } from '@omniviewdev/kit';
import { nodeTabs } from '@omniviewdev/kubernetes-extension-points';

import { nodePlacement } from '../../extensions/details';
import { nodeReferences } from '../../metrics/bounds';
import { useNodeUsage } from '../../metrics/usage';
import { column, typeOf, type KindDefinition } from '../definition';
import { DELETING, DELETION_PATH, DELETING_CHOICE, deletingOption } from '../leaving';
import { ageCell, none, statusCell, textCell } from '../display';
import { versionText } from '../fields';
import { resourceFilters } from '../resourceFilters';
import { problemFilter, nodeRule } from '../verdicts';
import { nodeRowMenu } from '../rowActions';
import { NODE_ROW_ACTIONS } from '../rowItems';

import { nodeOverview } from './detail';
import { nodeRecord, nodeRow, nodeRows, nodeSearchText, type NodeRow } from './row';
import { useNodeShell } from './shell';

// Nodes are cluster-scoped. The list includes the kubelet version and the internal IP reported by each Node.

const identity = { group: '', version: 'v1', resource: 'nodes' } as const;

const filters = resourceFilters(
  nodeRecord,
  [
    {
      id: 'state',
      label: 'Status',
      aliases: ['State', 'Condition'],
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the displayed node state. NotReady takes precedence over a cordon.',
      kind: 'choice',
      options: [
        { value: 'ready', label: 'Ready', visual: { role: 'healthy' } },
        { value: 'notready', label: 'NotReady', visual: { role: 'error' } },
        { value: 'cordoned', label: 'Scheduling disabled', visual: { role: 'stopped' } },
        deletingOption,
      ],
      paths: ['/spec/unschedulable', '/status/conditions/*/type', '/status/conditions/*/status', DELETION_PATH],
      read: ({ status }) => {
        switch (status?.word) {
          case DELETING:
            return DELETING_CHOICE;
          case 'Ready':
            return 'ready';
          case 'NotReady':
            return 'notready';
          case 'Scheduling disabled':
            return 'cordoned';
          default:
            return undefined;
        }
      },
    },
    {
      id: 'version',
      label: 'Kubelet version',
      visual: { icon: 'server', tone: 'blue' },
      description: 'Match the full kubelet version, including any build suffix.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/status/nodeInfo/kubeletVersion'],
      read: ({ version }) => version,
    },
    problemFilter<NodeRow>(nodeRule, ['/spec/unschedulable', '/status/conditions/*/type', '/status/conditions/*/status']),
  ],
  {
    legacy: {
      ready: { field: 'state', value: 'ready' },
      notready: { field: 'state', value: 'notready' },
      cordoned: { field: 'state', value: 'cordoned' },
    },
  },
);

/** The kubelet version as the mock says it: three numbers (`v1.31.4`), with the whole version in the tip when it says more (`v1.31.4-eks-aeac579`). */
function versionCell({ version }: NodeRow): Cell {
  if (version === undefined) {
    return none('The Node reports no version yet.');
  }

  const { text, tip } = versionText(version);
  return tip === undefined ? { kind: 'text', text } : { kind: 'text', text, tip };
}

export const nodeDefinition: KindDefinition<NodeRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Node',
  shortNames: ['no'],
  namespaced: false,
  nouns: { one: 'Node', other: 'Nodes' },
  page: 'nodes',
  tile: { icon: 'server', tone: 'blue' },
  model: { row: nodeRow, rows: nodeRows, searchText: nodeSearchText, record: nodeRecord },
  reads: [
    '/spec/unschedulable',
    '/status/conditions/*/type',
    '/status/conditions/*/status',
    '/status/addresses',
    '/status/allocatable/cpu',
    '/status/allocatable/memory',
    '/status/nodeInfo/kubeletVersion',
    '/status/nodeInfo/osImage',
  ],
  metrics: { before: 'version', references: (row, resource) => nodeReferences(nodeRecord(row), resource) },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 179 px holds the longest state word of a Node, `Scheduling disabled`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 179, 'left', 'text'),
    column('version', 'Version', 'fixed', 80, 'left', 'text'),
    // Internal IP and OS Image are shown by the Columns chooser: CPU and Memory take their room, so that Conditions and Age stay on screen in a 1280 px window.
    column('address', 'Internal IP', 'fixed', 144, 'left', 'text', { defaultHidden: true }),
    column('osImage', 'OS Image', 'flex', 152, 'left', 'text', { defaultHidden: true }),
    column('conditions', 'Conditions', 'flex', 136, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    rowMenu: (row) => nodeRowMenu(nodeDefinition, row),
    rowActions: NODE_ROW_ACTIONS,
    identity: { tail: () => 0 },
    filters,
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
      display: ({ status }) => statusCell(status, 'The Node reports no status yet.'),
    },
    { id: 'version', sortValue: (row) => row.version, display: versionCell },
    {
      id: 'address',
      sortValue: (row) => row.address,
      display: ({ address }) => textCell(address, 'The Node reports no internal IP.', true),
    },
    {
      id: 'osImage',
      sortValue: (row) => row.osImage,
      display: ({ osImage }) => textCell(osImage, 'The Node reports no OS image.'),
    },
    {
      id: 'conditions',
      sortValue: (row) => row.conditions?.text,
      display: ({ conditions }) =>
        conditions === undefined
          ? none('The Node reports no conditions.')
          : { kind: 'text', ...conditions },
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The Node has no creation time.'),
    },
  ],
  // A Node lives in no namespace. The page owns its privileged shell session; the host adds catalog actions.
  detail: {
    page: 'node',
    identity: ['name'],
    overview: nodeOverview,
    hostDelete: true,
    readOnly: () => 'The kubelet and the control plane write a Node, so its YAML is read-only.',
    useSessions: useNodeShell,
    useSections: useNodeUsage,
    placeExtensions: nodePlacement,
    tabPoints: [nodeTabs.id],
  },
};
