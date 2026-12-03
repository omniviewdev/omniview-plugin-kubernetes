import { column, typeOf, type Cell, type KindDefinition } from '../definition';
import { ageCell, none, statusCell, textCell } from '../display';
import { versionText } from '../fields';
import { resourceFilters } from '../resourceFilters';

import { nodeCommands, nodeOverview } from './detail';
import { nodeRecord, nodeRow, nodeRows, nodeSearchText, type NodeRow } from './row';
import { useNodeShell } from './shell';

// Nodes are cluster-scoped. The list includes the kubelet version and the internal IP reported by each Node.

const identity = { group: '', version: 'v1', resource: 'nodes' } as const;

const filters = resourceFilters(
  nodeRecord,
  [
    {
      id: 'state',
      label: 'State',
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the displayed node state. NotReady takes precedence over a cordon.',
      kind: 'choice',
      options: [
        { value: 'ready', label: 'Ready', visual: { role: 'healthy' } },
        { value: 'notready', label: 'NotReady', visual: { role: 'error' } },
        { value: 'cordoned', label: 'Scheduling disabled', visual: { role: 'stopped' } },
      ],
      paths: ['/spec/unschedulable', '/status/conditions/*/type', '/status/conditions/*/status'],
      read: ({ status }) => {
        switch (status?.word) {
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
  namespaced: false,
  nouns: { one: 'Node', other: 'Nodes' },
  page: 'nodes',
  tile: { icon: 'server', tone: 'blue' },
  model: { row: nodeRow, rows: nodeRows, searchText: nodeSearchText, record: nodeRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 179 px holds the longest state word of a Node, `Scheduling disabled`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 179, 'left', 'text'),
    column('version', 'Version', 'fixed', 80, 'left', 'text'),
    column('address', 'Internal IP', 'fixed', 144, 'left', 'text'),
    column('osImage', 'OS Image', 'flex', 152, 'left', 'text'),
    column('conditions', 'Conditions', 'flex', 136, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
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
      display: ({ createdAt }, now) => ageCell(createdAt, now, 'The Node has no creation time.'),
    },
  ],
  // The page of one Node (`./detail.ts`), drawn by the generic detail page. It lives in no namespace: its route is its name. Its Node shell is the one command with an action (`./shell.tsx`).
  detail: { page: 'node', identity: ['name'], overview: nodeOverview, commands: nodeCommands, useActions: useNodeShell },
};
