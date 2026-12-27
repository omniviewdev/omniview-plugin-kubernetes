import { describe, expect, it } from 'vitest';

import { hostRecord } from '../testing';

import { nodeDefinition } from './definition';
import { nodeIsReady, nodeRow, nodeSearchText, type NodeRow } from './row';

// A Node lives in no namespace. Its internal IP comes from the status addresses.

const row = (object: unknown): NodeRow => nodeRow(hostRecord(object, 'row:1', nodeDefinition.type));
const ready = (status: string) => ({ type: 'Ready', status });
const node = (
  spec: Record<string, unknown> | undefined,
  status: Record<string, unknown> | undefined,
) =>
  row({
    metadata: {
      name: 'ip-10-20-12-143.eu-west-1.compute.internal',
      creationTimestamp: '2026-11-17T20:00:00Z',
    },
    ...(spec === undefined ? {} : { spec }),
    ...(status === undefined ? {} : { status }),
  });
const wellStatus = {
  conditions: [{ type: 'MemoryPressure', status: 'False' }, ready('True')],
  addresses: [
    { type: 'InternalIP', address: '10.20.12.143' },
    { type: 'Hostname', address: 'ip-10-20-12-143.eu-west-1.compute.internal' },
  ],
  nodeInfo: { kubeletVersion: 'v1.31.4-eks-aeac579', osImage: 'Ubuntu 24.04.1 LTS' },
};
const well = node({}, wellStatus);
const cell = (id: string, target: NodeRow = well) =>
  nodeDefinition.fields.find((field) => field.id === id)!.display(target);

describe('the definition', () => {
  it('names the type, the kind and the nouns', () => {
    expect(nodeDefinition).toMatchObject({
      type: 'k8s:/nodes',
      identity: { group: '', version: 'v1', resource: 'nodes' },
      kind: 'Node',
      nouns: { one: 'Node', other: 'Nodes' },
      page: 'nodes',
    });
  });

  it('lists operational status by default and keeps the address and the OS image in the Columns chooser', () => {
    expect(
      nodeDefinition.columns.map((column) => [column.id, column.label, column.defaultHidden]),
    ).toEqual([
      ['name', 'Name', false],
      ['status', 'Status', false],
      ['version', 'Version', false],
      ['address', 'Internal IP', true],
      ['osImage', 'OS Image', true],
      ['conditions', 'Conditions', false],
      ['age', 'Age', false],
    ]);
  });

  it('gives each column the fit, width, alignment and sort of the mock: a width that holds the longest state word, `Scheduling disabled`, with its glyph (7.2 px a character plus 42), and 80 px for a version', () => {
    const by = Object.fromEntries(nodeDefinition.columns.map((column) => [column.id, column]));

    expect(by.name).toMatchObject({
      fit: 'id',
      width: 160,
      align: 'left',
      sort: 'text',
      required: true,
    });
    expect(by.status).toMatchObject({ fit: 'fixed', width: 179, align: 'left', sort: 'text' });
    expect(by.version).toMatchObject({ fit: 'fixed', width: 80, align: 'left', sort: 'text' });
    expect(by.address).toMatchObject({ fit: 'fixed', width: 144, align: 'left', sort: 'text' });
    expect(by.age).toMatchObject({ fit: 'fixed', width: 59, align: 'left', sort: 'time' });
  });

  it('keeps no name tail and opens its detail page by name alone', () => {
    expect(nodeDefinition.list.identity.tail(well)).toBe(0);
    expect(nodeDefinition.detail).toMatchObject({ page: 'node', identity: ['name'] });
  });
});

describe('the filter catalog', () => {
  const { filters } = nodeDefinition.list;
  const state = filters.fields.find(({ id }) => id === 'state');
  const version = filters.fields.find(({ id }) => id === 'version');
  if (state?.kind !== 'choice' || version?.kind !== 'string') {
    throw new Error('Expected Node State and Kubelet version filters');
  }

  it('preserves the state presets with their displayed glyphs', () => {
    expect(filters.legacy).toEqual({
      ready: { field: 'state', value: 'ready' },
      notready: { field: 'state', value: 'notready' },
      cordoned: { field: 'state', value: 'cordoned' },
    });
    expect(state.options).toMatchObject([
      { value: 'ready', label: 'Ready', visual: { role: 'healthy' } },
      { value: 'notready', label: 'NotReady', visual: { role: 'error' } },
      { value: 'cordoned', label: 'Scheduling disabled', visual: { role: 'stopped' } },
      { value: 'deleting', label: 'Deleting', visual: { role: 'info' } },
    ]);
  });

  it('matches the displayed state and gives NotReady precedence over a cordon', () => {
    expect(state.read(well)).toBe('ready');
    expect(state.read(node({ unschedulable: true }, wellStatus))).toBe('cordoned');
    expect(state.read(node({ unschedulable: true }, { conditions: [ready('Unknown')] }))).toBe(
      'notready',
    );
    expect(state.read(node({}, { conditions: [] }))).toBeUndefined();
    expect(state.read(node({}, undefined))).toBeUndefined();
  });

  it('uses the full kubelet version rather than the shortened cell text', () => {
    expect(version.read(well)).toBe('v1.31.4-eks-aeac579');
    expect(version.read(node({}, {}))).toBeUndefined();
  });

  it('does not match omitted Node inputs, even when the record still contains them', () => {
    const host = hostRecord(
      { metadata: { name: 'worker' }, spec: { unschedulable: true }, status: wellStatus },
      undefined,
      nodeDefinition.type,
    );
    const partial = (paths: string[]) =>
      nodeRow({ ...host, record: { ...host.record, coverage: { kind: 'partial', paths } } });

    expect(state.read(partial(['/status/conditions/1/status']))).toBeNull();
    expect(state.read(partial(['/status/conditions/1/type']))).toBeNull();
    expect(state.read(partial(['/spec/unschedulable']))).toBeNull();
    const hiddenVersion = partial(['/status/nodeInfo']);
    expect(version.read(hiddenVersion)).toBeNull();
    expect(state.read(hiddenVersion)).toBe('cordoned');
    const hiddenSiblings = partial(['/status/nodeInfo/osImage', '/status/conditions/0/message']);
    expect(version.read(hiddenSiblings)).toBe('v1.31.4-eks-aeac579');
    expect(state.read(hiddenSiblings)).toBe('cordoned');
  });
});

describe("the state: kubectl's `printNode`, and the mock's word for a Node that is cordoned", () => {
  it('is Ready when the Ready condition is True', () => {
    expect(well.status).toEqual({ word: 'Ready', role: 'healthy' });
  });

  it('is NotReady for a Ready condition that is not True, False or Unknown: kubectl prints only whether it is True', () => {
    expect(node({}, { conditions: [ready('False')] }).status).toEqual({
      word: 'NotReady',
      role: 'error',
    });
    expect(node({}, { conditions: [ready('Unknown')] }).status).toEqual({
      word: 'NotReady',
      role: 'error',
    });
  });

  it('is Unknown when the Node has no Ready condition: no kubelet has reported yet', () => {
    expect(node({}, { conditions: [{ type: 'MemoryPressure', status: 'False' }] }).status).toEqual({
      word: 'Unknown',
      role: 'attention',
    });
    expect(node({}, {}).status?.word).toBe('Unknown');
  });

  it('is Scheduling disabled for a Node that is Ready and cordoned (K61.1: the word for SchedulingDisabled), and never hides a Node that is not Ready', () => {
    expect(node({ unschedulable: true }, wellStatus).status).toEqual({
      word: 'Scheduling disabled',
      role: 'stopped',
    });
    expect(node({ unschedulable: true }, { conditions: [ready('Unknown')] }).status?.word).toBe(
      'NotReady',
    );
    expect(node({ unschedulable: true }, { conditions: [] }).status?.word).toBe('Unknown');
  });

  it('says nothing for a Node that has no status: no word is made up', () => {
    expect(node({}, undefined).status).toBeUndefined();
  });
});

// How many Nodes are ready is a count the cluster overview says (`2 · 1 ready`): a Node is ready when its Ready condition is True, which `nodeState` words as Ready, or as Scheduling disabled for one that is cordoned.
describe('nodeIsReady: whether the Ready condition is True', () => {
  it('is true for a Node that is Ready, and for one that is Ready and cordoned: the cordon is the word, the condition is the same', () => {
    expect(nodeIsReady(well)).toBe(true);
    expect(nodeIsReady(node({ unschedulable: true }, wellStatus))).toBe(true);
  });

  it('is false for a Node that is not Ready (False or Unknown), for one that has reported no Ready condition, and for one that has no status', () => {
    expect(nodeIsReady(node({}, { conditions: [ready('False')] }))).toBe(false);
    expect(nodeIsReady(node({}, { conditions: [ready('Unknown')] }))).toBe(false);
    expect(
      nodeIsReady(node({}, { conditions: [{ type: 'MemoryPressure', status: 'False' }] })),
    ).toBe(false);
    expect(nodeIsReady(node({ unschedulable: true }, { conditions: [ready('Unknown')] }))).toBe(
      false,
    );
    expect(nodeIsReady(node({}, undefined))).toBe(false);
  });
});

describe('the row: the version and the address', () => {
  it('reads the kubelet version, and the address of the InternalIP', () => {
    expect(well).toMatchObject({
      name: 'ip-10-20-12-143.eu-west-1.compute.internal',
      namespace: '',
      version: 'v1.31.4-eks-aeac579',
      address: '10.20.12.143',
    });
  });

  it('has no address for a Node that reports none, and none of what the status does not hold', () => {
    expect(node({}, { addresses: [{ type: 'Hostname', address: 'x' }] }).address).toBeUndefined();
    expect(node({}, undefined)).toMatchObject({ version: undefined, address: undefined });
  });

  it('searches the name, status and inventory', () => {
    const text = nodeSearchText(well);
    for (const part of [
      'ip-10-20-12-143',
      'ready',
      'v1.31.4',
      '10.20.12.143',
      'ubuntu 24.04.1 lts',
      'memorypressure',
    ]) {
      expect(text).toContain(part);
    }
  });
});

describe('the cells', () => {
  it("draws the word with its role, and the version as three numbers with the whole version in the tip (the mock's `v1.31.4`)", () => {
    expect(cell('status')).toEqual({
      kind: 'status',
      label: 'Ready',
      role: 'healthy',
    });
    expect(cell('version')).toEqual({ kind: 'text', text: 'v1.31.4', tip: 'v1.31.4-eks-aeac579' });
  });

  it('draws the internal IP in the code face', () => {
    expect(cell('address')).toEqual({ kind: 'text', text: '10.20.12.143', mono: true });
  });

  it('shows OS image and active conditions independently of readiness and cordon', () => {
    const cordoned = node(
      { unschedulable: true },
      {
        conditions: [
          ready('False'),
          { type: 'MemoryPressure', status: 'True' },
          { type: 'NetworkUnavailable', status: 'Unknown' },
        ],
      },
    );

    expect(cell('osImage')).toEqual({ kind: 'text', text: 'Ubuntu 24.04.1 LTS' });
    expect(cell('conditions')).toEqual({
      kind: 'text',
      text: 'No warnings',
      tip: 'MemoryPressure: False, Ready: True',
    });
    expect(cell('conditions', cordoned)).toEqual({
      kind: 'text',
      text: 'NotReady, MemoryPressure, NetworkUnavailable unknown, Cordoned',
      tip: 'Ready: False, MemoryPressure: True, NetworkUnavailable: Unknown, Scheduling disabled',
    });
  });

  it('draws a version that is only three numbers whole, with no tip, and one that has no such form as it is', () => {
    expect(cell('version', node({}, { nodeInfo: { kubeletVersion: 'v1.35.0' } }))).toEqual({
      kind: 'text',
      text: 'v1.35.0',
    });
    expect(cell('version', node({}, { nodeInfo: { kubeletVersion: 'custom-build' } }))).toEqual({
      kind: 'text',
      text: 'custom-build',
    });
  });

  it('draws a dash that says why for what the Node does not state', () => {
    const bare = node({}, undefined);
    expect(cell('status', bare)).toEqual({
      kind: 'none',
      reason: 'The Node reports no status yet.',
    });
    expect(cell('version', bare)).toEqual({
      kind: 'none',
      reason: 'The Node reports no version yet.',
    });
    expect(cell('address', bare)).toEqual({
      kind: 'none',
      reason: 'The Node reports no internal IP.',
    });
    expect(cell('osImage', bare)).toEqual({
      kind: 'none',
      reason: 'The Node reports no OS image.',
    });
    expect(cell('conditions', bare)).toEqual({
      kind: 'none',
      reason: 'The Node reports no conditions.',
    });
  });

  it('sorts by status, inventory and age', () => {
    const sortOf = (id: string) =>
      nodeDefinition.fields.find((field) => field.id === id)!.sortValue(well);
    expect([sortOf('status'), sortOf('version')]).toEqual(['Ready', 'v1.31.4-eks-aeac579']);
    expect(sortOf('address')).toBe('10.20.12.143');
    expect(sortOf('osImage')).toBe('Ubuntu 24.04.1 LTS');
    expect(sortOf('conditions')).toBe('No warnings');
    expect(sortOf('age')).toBe(Date.UTC(2026, 10, 17, 20, 0, 0));
  });
});
