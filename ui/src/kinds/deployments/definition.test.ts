import { describe, expect, it } from 'vitest';

import { hostRecord } from '../testing';

import { deploymentDefinition } from './definition';
import { deploymentObject } from './object';
import { deploymentRow, deploymentSearchText, type DeploymentRow } from './row';

// The Deployment definition, as the mock's `PRINTER.Deployment` has it (MOCK k8s-resource-definitions.js:745-749; ch17 K60.3): Status, Ready, Up-to-date and Age after the name; the wide set
// (Available, Images) and the Columns chooser wait for the list page to have them.

const row = (object: unknown, omitted?: string[]): DeploymentRow => {
  const host = hostRecord(object, 'row:1', deploymentDefinition.type);
  return deploymentRow(omitted === undefined ? host : {
    ...host,
    record: { ...host.record, coverage: { kind: 'partial', paths: omitted } },
  });
};
const deployment = (spec: Record<string, unknown>, status: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) =>
  row({ metadata: { name: 'cart-api', namespace: 'checkout', creationTimestamp: '2026-11-02T20:00:00Z' }, spec, ...(status === undefined ? {} : { status }), ...extra });

const well = deployment({ replicas: 3 }, { replicas: 3, readyReplicas: 3, availableReplicas: 3, updatedReplicas: 3 });
const half = deployment({ replicas: 2 }, { replicas: 2, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 2 });
const cell = (id: string, target: DeploymentRow = well) => deploymentDefinition.fields.find((field) => field.id === id)!.display(target);

describe('the definition', () => {
  it('names the type, the kind and the nouns', () => {
    expect(deploymentDefinition).toMatchObject({
      type: 'k8s:apps/deployments',
      identity: { group: 'apps', version: 'v1', resource: 'deployments' },
      kind: 'Deployment',
      nouns: { one: 'Deployment', other: 'Deployments' },
      page: 'deployments',
    });
  });

  it('lists the columns of the mock\'s default set: the identity, Status, Ready, Up-to-date, Age', () => {
    expect(deploymentDefinition.columns.map((column) => [column.id, column.label, column.defaultHidden])).toEqual([
      ['name', 'Name', false],
      ['status', 'Status', false],
      ['ready', 'Ready', false],
      ['updated', 'Up-to-date', false],
      ['age', 'Age', false],
    ]);
  });

  it('gives each column the fit, width, alignment and sort of the mock: counts to the right, a width that holds the longest state word', () => {
    const by = Object.fromEntries(deploymentDefinition.columns.map((column) => [column.id, column]));

    expect(by.name).toMatchObject({ fit: 'id', width: 160, align: 'left', sort: 'text', required: true });
    expect(by.status).toMatchObject({ fit: 'fixed', width: 150, align: 'left', sort: 'text' });
    expect(by.ready).toMatchObject({ fit: 'fixed', width: 59, align: 'right', sort: 'ratio' });
    expect(by.updated).toMatchObject({ fit: 'fixed', width: 90, align: 'right', sort: 'number' });
    expect(by.age).toMatchObject({ fit: 'fixed', width: 59, align: 'left', sort: 'time' });
  });

  it('has a page of one Deployment, named by its namespace and its name (the list links to it), and no tail to keep on a name that was not generated', () => {
    expect(deploymentDefinition.detail).toMatchObject({ page: 'deployment', identity: ['namespace', 'name'] });
    expect(deploymentDefinition.list.identity.tail(well)).toBe(0);
  });
});

describe('Deployment filters', () => {
  const { filters } = deploymentDefinition.list;
  const state = filters.fields.find(({ id }) => id === 'state');
  const strategy = filters.fields.find(({ id }) => id === 'strategy');
  const labels = filters.fields.find(({ id }) => id === 'labels');
  const annotations = filters.fields.find(({ id }) => id === 'annotations');
  if (state?.kind !== 'choice' || strategy?.kind !== 'choice' || labels?.kind !== 'keyed' || annotations?.kind !== 'keyed') {
    throw new Error('Expected Deployment state, strategy and metadata filters');
  }

  it('migrates the four previous presets to their exact state choices', () => {
    expect(filters.legacy).toEqual({
      available: { field: 'state', value: 'available' },
      progressing: { field: 'state', value: 'progressing' },
      partial: { field: 'state', value: 'partial' },
      unavailable: { field: 'state', value: 'unavailable' },
    });
  });

  it.each([
    ['available', well],
    ['progressing', deployment({ replicas: 2 }, { readyReplicas: 2, availableReplicas: 2, updatedReplicas: 1 })],
    ['partial', half],
    ['unavailable', deployment({ replicas: 2 }, { readyReplicas: 2, updatedReplicas: 2 })],
    ['scaled-to-zero', deployment({ replicas: 0 }, {})],
    ['paused', deployment({ replicas: 0, paused: true }, {})],
  ] as const)('matches %s and uses the table’s status label and role', (value, target) => {
    expect(state.read(target)).toBe(value);
    const displayed = cell('status', target);
    if (displayed.kind !== 'status') throw new Error('Expected a displayed status');
    expect(state.options.find((option) => option.value === value))
      .toMatchObject({ label: displayed.label, visual: { role: displayed.role } });
  });

  it('distinguishes missing status from withheld inputs and ignores unrelated omissions', () => {
    const object = { spec: { replicas: 2 }, status: { readyReplicas: 2, updatedReplicas: 2 } };
    expect(state.read(deployment({ replicas: 2 }, undefined))).toBeUndefined();
    expect(state.read(row(object, ['/status/availableReplicas']))).toBeNull();
    expect(state.read(row(object, ['/spec/paused']))).toBeNull();
    expect(state.read(row(object, ['/status']))).toBeNull();
    expect(state.read(row(object, ['/status/conditions', '/spec/strategy']))).toBe('unavailable');
  });

  it('matches the exact rollout strategy without deriving a default', () => {
    expect(strategy.options.map(({ value }) => value)).toEqual(['RollingUpdate', 'Recreate']);
    const rolling = { spec: { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1 } } } };
    expect(strategy.read(row(rolling, ['/spec/strategy/rollingUpdate']))).toBe('RollingUpdate');
    expect(strategy.read(row({ spec: { strategy: { type: 'Recreate' } } }))).toBe('Recreate');
    expect(strategy.read(row({ spec: {} }))).toBeUndefined();
    expect(strategy.read(row(rolling, ['/spec/strategy/type']))).toBeNull();
  });

  it('matches only the Deployment’s metadata, not its selector or Pod template', () => {
    const target = row({
      metadata: { labels: { app: 'checkout', track: '' }, annotations: { 'ops.example/managed': 'managed by a tool' } },
      spec: {
        selector: { matchLabels: { 'selector-only': 'yes' } },
        template: { metadata: { labels: { app: 'pod', 'template-only': 'yes' }, annotations: { 'ops.example/pod': 'pod' } } },
      },
    });
    expect(labels.read(target, 'app')).toBe('checkout');
    expect(labels.read(target, 'track')).toBe('');
    expect(labels.read(target, 'selector-only')).toBeUndefined();
    expect(labels.read(target, 'template-only')).toBeUndefined();
    expect(annotations.read(target, 'ops.example/managed')).toBe(true);
    expect(annotations.read(target, 'ops.example/pod')).toBeUndefined();
  });
});

describe('the cells', () => {
  it('shows the name as text, and the counts as mono text', () => {
    expect(cell('name')).toEqual({ kind: 'text', text: 'cart-api' });
    expect(cell('ready')).toEqual({ kind: 'text', text: '3/3', mono: true });
    expect(cell('updated')).toEqual({ kind: 'text', text: '3', mono: true });
  });

  it('draws the state with its role: the word kept, the glyph the role\'s', () => {
    expect(cell('status')).toEqual({ kind: 'status', label: 'Available', role: 'healthy' });
    expect(cell('status', half)).toEqual({ kind: 'status', label: 'Partially ready', role: 'attention' });
    expect(cell('status', deployment({ replicas: 2 }, { replicas: 2 }))).toEqual({ kind: 'status', label: 'Unavailable', role: 'error' });
    expect(cell('status', deployment({ replicas: 0 }, {}))).toEqual({ kind: 'status', label: 'Scaled to zero', role: 'stopped' });
  });

  it('watches Ready: a count below the wanted one is a state of its own, with the words in its tip (the mock\'s `watch`)', () => {
    expect(cell('ready', half)).toEqual({ kind: 'status', label: '1/2', role: 'attention', tip: '1 of 2 ready' });
    expect(cell('ready', deployment({ replicas: 0 }, {}))).toEqual({ kind: 'text', text: '0/0', mono: true });
  });

  it('shows the age in one unit, and the absolute time for the tip', () => {
    expect(cell('age')).toEqual({ kind: 'age', at: Date.UTC(2026, 10, 2, 20, 0, 0) });
  });

  it('shows a dash with its reason where the object states nothing, never 0 or an invented word (ch13 D7)', () => {
    const bare = row({ metadata: { name: 'crashloop' } });

    for (const id of ['ready', 'status', 'updated', 'age']) {
      expect(cell(id, bare).kind, id).toBe('none');
      expect(cell(id, bare), id).toMatchObject({ reason: expect.stringMatching(/\S/) as string });
    }
  });

  it('holds a missing count as the API\'s zero once the object has a status: kubectl prints 0 for what the status omits', () => {
    const fresh = deployment({ replicas: 2 }, {});

    expect(fresh.ready).toEqual({ ready: 0, total: 2 });
    expect(fresh.updated).toBe(0);
  });
});

describe('the row and what a person can search for', () => {
  it('derives the row once per record object, and a changed record gets a new one', () => {
    const record = hostRecord({ metadata: { name: 'a' }, spec: { replicas: 1 }, status: {} }, 'row:a', deploymentDefinition.type);
    const changed = hostRecord({ metadata: { name: 'a' }, spec: { replicas: 2 }, status: {} }, 'row:a', deploymentDefinition.type);

    expect(deploymentDefinition.model.row(record)).toBe(deploymentDefinition.model.row(record));
    expect(deploymentDefinition.model.row(changed)).not.toBe(deploymentDefinition.model.row(record));
  });

  it('holds the name, namespace, ready, state and Up-to-date in the search text, lower case', () => {
    const text = deploymentSearchText(half);

    expect(text).toContain('cart-api');
    expect(text).toContain('checkout');
    expect(text).toContain('1/2');
    expect(text).toContain('partially ready');
    expect(text).toBe(text.toLowerCase());
  });

  it('does not throw on a body that is not a Deployment: an empty identity and nothing else', () => {
    for (const body of [{}, null, 'text', 7, [], { metadata: { name: 7 } }]) {
      const decoded = row(body);

      expect(decoded).toMatchObject({ name: '', namespace: '', nameTail: 0 });
      expect(decoded.ready).toBeUndefined();
      expect(decoded.status).toBeUndefined();
    }
    expect(deploymentObject(hostRecord('text', 'row:x', deploymentDefinition.type))).toEqual({});
  });
});

it('filters by the word the overview counts a Deployment by', () => {
  const problem = deploymentDefinition.list.filters.fields.find(({ id }) => id === 'problem');
  expect([problem?.kind, problem?.label]).toEqual(['string', 'Problem']);
});
