import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { detailTarget } from '../index';
import { hostRecord } from '../testing';

import { podDefinition } from './definition';
import { podRow, podSearchText } from './row';

// The Pod definition has the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4, MOCK
// k8s-resource-definitions.js:1053-1086): columns, the list rules, and one display function per field that answers a Cell.

const row = (object: unknown) => podRow(hostRecord(object));
const running = row({
  metadata: {
    name: 'cart-api-86bf766589-78whc',
    namespace: 'checkout',
    creationTimestamp: '2026-10-30T20:00:00Z',
  },
  spec: { nodeName: 'node-1', containers: [{ name: 'app' }, { name: 'proxy' }] },
  status: {
    phase: 'Running',
    podIP: '10.244.0.6',
    containerStatuses: [
      { name: 'app', ready: true, restartCount: 1234, state: { running: {} } },
      { name: 'proxy', ready: true, restartCount: 0, state: { running: {} } },
    ],
  },
});
const bare = row({ metadata: { name: 'crashloop' } });

describe('the definition', () => {
  it('names the type and the kind', () => {
    expect(podDefinition).toMatchObject({
      type: 'k8s:/pods',
      kind: 'Pod',
      nouns: { one: 'Pod', other: 'Pods' },
    });
  });

  it('lists operational status by default and keeps inventory in the Columns chooser', () => {
    expect(
      podDefinition.columns.map((column) => [column.id, column.label, column.defaultHidden]),
    ).toEqual([
      ['name', 'Name', false],
      ['ready', 'Ready', false],
      ['status', 'Status', false],
      ['restarts', 'Restarts', false],
      ['age', 'Age', false],
      ['node', 'Node', false],
      ['ip', 'IP', true],
      ['containers', 'Containers', true],
      ['controlledBy', 'Controlled By', true],
      ['qos', 'QoS', true],
    ]);
  });

  it('sets each column width, fit, alignment and sort', () => {
    const by = Object.fromEntries(podDefinition.columns.map((column) => [column.id, column]));

    expect(by.name).toMatchObject({
      fit: 'id',
      width: 160,
      align: 'left',
      sort: 'text',
      required: true,
    });
    expect(by.ready).toMatchObject({ fit: 'fixed', width: 59, align: 'right', sort: 'ratio' });
    expect(by.status).toMatchObject({ fit: 'fixed', width: 157, align: 'left', sort: 'text' });
    expect(by.restarts).toMatchObject({ fit: 'fixed', width: 72, align: 'right', sort: 'number' });
    expect(by.age).toMatchObject({ fit: 'fixed', width: 59, align: 'left', sort: 'time' });
    expect(by.node).toMatchObject({ fit: 'fixed', width: 180, align: 'left', sort: 'text' });
    expect(by.ip).toMatchObject({ fit: 'fixed', width: 144, align: 'left', sort: 'text' });
  });

  it('has one display function for each column', () => {
    expect(podDefinition.fields.map((field) => field.id)).toEqual(
      podDefinition.columns.map((column) => column.id),
    );
  });
});

describe('the list rules', () => {
  const { list } = podDefinition;

  it('sorts by Name, ascending, until told otherwise', () => {
    expect(list.defaultSort).toEqual({ id: 'name', direction: 'asc' });
  });

  it('keeps the tail of a generated name whole', () => {
    expect(list.identity.tail(running)).toBe('-78whc'.length);
    expect(list.identity.tail(bare)).toBe(0);
  });

  const state = list.filters.fields.find(({ id }) => id === 'state')!;
  const node = list.filters.fields.find(({ id }) => id === 'node')!;
  if (state.kind !== 'choice' || node.kind !== 'string') throw new Error('Expected scalar State and Node filters');

  it('migrates each previous preset to the same State option', () => {
    expect(state).toMatchObject({
      kind: 'choice',
      options: [
        { value: 'running', label: 'Running' },
        { value: 'pending', label: 'Pending' },
        { value: 'failed', label: 'Failed' },
        { value: 'completed', label: 'Completed' },
      ],
    });
    expect(list.filters.legacy).toEqual({
      running: { field: 'state', value: 'running' },
      pending: { field: 'state', value: 'pending' },
      failed: { field: 'state', value: 'failed' },
      completed: { field: 'state', value: 'completed' },
    });
  });

  describe('State: Running is the word, Pending and Failed are roles, Completed is two words', () => {
    const withStatus = (phase: string, containerState?: Record<string, unknown>) =>
      row({
        metadata: { name: 'x' },
        spec: { containers: [{ name: 'a' }] },
        status: {
          phase,
          ...(containerState ? { containerStatuses: [{ name: 'a', state: containerState }] } : {}),
        },
      });

    it.each([
      ['Running', { running: {} }, 'running'],
      ['Pending', undefined, 'pending'],
      ['Pending', { waiting: { reason: 'ContainerCreating' } }, 'pending'],
      ['Running', { waiting: { reason: 'CrashLoopBackOff' } }, 'failed'],
      ['Failed', { terminated: { exitCode: 1, reason: 'Error' } }, 'failed'],
      ['Failed', { terminated: { exitCode: 137, reason: 'OOMKilled' } }, 'failed'],
      ['Succeeded', { terminated: { exitCode: 0, reason: 'Completed' } }, 'completed'],
      ['Succeeded', undefined, 'completed'],
    ] as const)('uses the displayed status of phase %s with container state %j for %s', (phase, containerState, value) => {
      const target = withStatus(phase, containerState);
      expect(state.read(target)).toBe(value);
      const cell = podDefinition.fields.find((field) => field.id === 'status')!.display(target, detailTarget);
      if (cell.kind !== 'status') throw new Error('Expected a rendered Status role');
      expect(state.options.find((option) => option.value === value)?.visual)
        .toEqual(value === 'pending' ? { role: cell.role, queued: true } : { role: cell.role });
    });

    it('leaves unclassified and unreported words out of the buckets', () => {
      expect(state.read(row({
        metadata: { name: 'x', deletionTimestamp: '2026-10-30T20:00:00Z' },
        status: { phase: 'Running', reason: 'NodeLost' },
      }))).toBeUndefined();
      expect(state.read(bare)).toBeUndefined();
    });
  });

  const observed = { metadata: { name: 'x' }, spec: { nodeName: 'worker-01' }, status: { phase: 'Running' } };
  const limited = (paths: string[], object: unknown = observed) => {
    const host = hostRecord(object);
    return podRow({ ...host, record: { ...host.record, coverage: { kind: 'partial', paths } } });
  };

  it('exposes exact Node names and distinguishes empty, unreported and withheld values', () => {
    expect(node.read(running)).toBe('node-1');
    expect(node.read(row({ spec: { nodeName: 'Worker-01' } }))).toBe('Worker-01');
    expect(node.read(row({ spec: { nodeName: '' } }))).toBeUndefined();
    expect(node.read(bare)).toBeUndefined();
    expect(node.read(limited(['/spec/nodeName'], { metadata: { name: 'x' } }))).toBeNull();
    expect(node.read(limited(['/spec']))).toBeNull();
    expect(node.read(limited(['/spec/containers', '/spec/nodeNameHint']))).toBe('worker-01');
    expect(node.read(limited(['/spec/containers'], { metadata: { name: 'x' } }))).toBeUndefined();
  });

  it('finds Controlled by, QoS class and Pod IP from the fields the columns read, and withholds them with their inputs', () => {
    const [controlledBy, qos, ip] = ['controlled-by', 'qos', 'ip'].map((id) => list.filters.fields.find((field) => field.id === id)!);
    const owned = row({
      metadata: { name: 'x', ownerReferences: [{ kind: 'ReplicaSet', name: 'cart-api-86bf766589', controller: true }] },
      status: { phase: 'Running', qosClass: 'Burstable', podIPs: [{ ip: '10.244.0.7' }] },
    });
    expect([controlledBy, qos, ip].map((field) => (field as { read: (r: typeof owned) => unknown }).read(owned)))
      .toEqual(['ReplicaSet/cart-api-86bf766589', 'Burstable', '10.244.0.7']);
    expect(qos).toMatchObject({ kind: 'choice', options: [{ value: 'Guaranteed' }, { value: 'Burstable' }, { value: 'BestEffort' }] });
    const read = (field: typeof ip, target: typeof owned) => (field as { read: (r: typeof owned) => unknown }).read(target);
    expect(read(controlledBy!, bare)).toBeUndefined();
    expect(read(controlledBy!, limited(['/metadata/ownerReferences/0/controller']))).toBeNull();
    expect(read(qos!, limited(['/status/qosClass']))).toBeNull();
    expect(read(ip!, limited(['/status/podIPs/0/ip']))).toBeNull();
    expect(read(ip!, limited(['/spec/containers']))).toBeUndefined();
  });

  it('answers Status by its column name and keeps State and Phase as search words', () => {
    expect(state).toMatchObject({ id: 'state', label: 'Status', aliases: ['State', 'Phase'] });
    expect(podDefinition.columns.find((column) => column.id === 'status')?.label).toBe(state.label);
  });

  it('does not use State when an overriding printer input is withheld', () => {
    expect(state.read(limited(['/metadata/deletionTimestamp']))).toBeNull();
    expect(state.read(limited(['/spec/initContainers/0/restartPolicy']))).toBeNull();
    expect(state.read(limited(['/status/containerStatuses/0/state/waiting/reason']))).toBeNull();
    expect(state.read(limited(['/status/containerStatuses/0/state/running/startedAt']))).toBeNull();
    expect(state.read(limited(['/status/conditions/0']))).toBeNull();
    expect(state.read(limited(['/status/podIP', '/status/containerStatuses/0/restartCount']))).toBe('running');
    expect(state.read(limited(['']))).toBeNull();
    expect(state.read(limited([]))).toBeNull();
  });

  it('honors Kubernetes model coverage without trusting an unsupported representation', () => {
    const host = hostRecord(observed);
    const model = 'kubernetes.model.v1/v1';
    const projected = podRow({ ...host, record: {
      ...host.record,
      representation: { id: model, revision: model },
      coverage: { kind: 'partial', paths: ['/metadata/managedFields'] },
    } });
    expect(state.read(projected)).toBe('running');
    expect(node.read(projected)).toBe('worker-01');

    const unsupported = podRow({ ...host, record: {
      ...host.record,
      representation: { ...host.record.representation, revision: 'other' },
    } });
    expect(state.read(unsupported)).toBeNull();
    expect(node.read(unsupported)).toBeNull();
  });
});

describe('metadata filters', () => {
  const { filters } = podDefinition.list;
  const labels = filters.fields.find(({ id }) => id === 'labels');
  const annotations = filters.fields.find(({ id }) => id === 'annotations');
  if (labels?.kind !== 'keyed' || annotations?.kind !== 'keyed') throw new Error('Expected keyed metadata filters');

  const app = 'app.kubernetes.io/name';
  const lastApplied = 'kubectl.kubernetes.io/last-applied-configuration';
  const object = {
    metadata: {
      name: 'api',
      labels: { [app]: 'Shop-API', release: '', 'app.kubernetes.io/name-extra': 'Canary' },
      annotations: { [lastApplied]: '{"kind":"Pod"}', note: '' },
    },
  };
  const withRecord = (body: unknown, changes: Partial<HostRecord['record']>) => {
    const host = hostRecord(body);
    return podRow({ ...host, record: { ...host.record, ...changes } });
  };
  const withOmissions = (paths: readonly string[], body: unknown = object) =>
    withRecord(body, { coverage: { kind: 'partial', paths } });
  const withTaggedMetadata = (value: Extract<Value, { kind: 'map' }>['value']) =>
    withRecord(object, { body: { kind: 'map', value: { metadata: { kind: 'map', value } } } });
  const keySnapshot = (keys: { readonly names: Iterable<string>; readonly complete: boolean } | null) =>
    keys === null ? null : { names: Array.from(keys.names).sort(), complete: keys.complete };

  it('pins only the frequent fields, Status then Node, and leaves Labels and Annotations to Add condition', () => {
    expect(filters.primary).toBe('state');
    expect(filters.pinned).toEqual(['state', 'node']);
  });

  it('gives each recommended facet a distinct glyph, tone and description', () => {
    const icons = new Set<unknown>();
    const tones = new Set<unknown>();
    const descriptions = new Set<string>();
    for (const id of filters.pinned ?? []) {
      const field = filters.fields.find((candidate) => candidate.id === id);
      expect(field?.description).toEqual(expect.stringMatching(/\S/));
      expect(field?.visual).toEqual({ icon: expect.any(String), tone: expect.any(String) });
      if (field?.visual === undefined || !('icon' in field.visual)) throw new Error(`Missing field glyph for ${id}`);
      icons.add(field.visual.icon);
      tones.add(field.visual.tone);
      descriptions.add(field.description ?? '');
    }
    expect(icons.size).toBe(2);
    expect(tones.size).toBe(2);
    expect(descriptions.size).toBe(2);
  });

  it('finds observed keys in complete object and model records and returns exact label text', () => {
    const model = 'kubernetes.model.v1/v1';
    for (const target of [
      row(object),
      withRecord(object, {
        representation: { id: model, revision: model },
        coverage: { kind: 'partial', paths: ['/metadata/managedFields'] },
      }),
    ]) {
      expect(keySnapshot(labels.keys(target))).toEqual({
        names: [app, 'app.kubernetes.io/name-extra', 'release'],
        complete: true,
      });
      expect(labels.keyMode(app)).toBe('values');
      expect(labels.read(target, app)).toBe('Shop-API');
      expect(labels.read(target, 'release')).toBe('');
      expect(keySnapshot(annotations.keys(target))).toEqual({ names: [lastApplied, 'note'], complete: true });
      expect(annotations.keyMode(lastApplied)).toBe('presence');
      expect(annotations.read(target, lastApplied)).toBe(true);
      expect(annotations.read(target, 'note')).toBe(true);
    }
  });

  it('does not confuse unreported or empty maps with unavailable maps', () => {
    for (const target of [bare, row({ metadata: { name: 'api', labels: {}, annotations: {} } })]) {
      expect(keySnapshot(labels.keys(target))).toEqual({ names: [], complete: true });
      expect(keySnapshot(annotations.keys(target))).toEqual({ names: [], complete: true });
      expect(labels.read(target, app)).toBeUndefined();
      expect(annotations.read(target, lastApplied)).toBeUndefined();
    }
    for (const target of [
      row({ metadata: { name: 'api', labels: [], annotations: null } }),
      row({ metadata: 'not a map' }),
      row(null),
      { ...bare },
      withRecord(object, { representation: { id: 'kubernetes.object.v1/v1', revision: 'other' } }),
      withRecord(object, { representation: { id: 'other/v1', revision: 'other/v1' } }),
    ]) {
      expect(labels.keys(target)).toBeNull();
      expect(annotations.keys(target)).toBeNull();
      expect(labels.read(target, app)).toBeNull();
      expect(annotations.read(target, lastApplied)).toBeNull();
    }
  });

  it('reports known sibling keys and incomplete discovery when coverage omits exact keys', () => {
    const target = withOmissions(
      [
        '/metadata/labels/app.kubernetes.io~1name',
        '/metadata/annotations/kubectl.kubernetes.io~1last-applied-configuration',
      ],
      { metadata: { name: 'api', labels: { 'app.kubernetes.io/name-extra': 'Canary' }, annotations: { note: '' } } },
    );
    expect(keySnapshot(labels.keys(target))).toEqual({
      names: ['app.kubernetes.io/name-extra'],
      complete: false,
    });
    expect(keySnapshot(annotations.keys(target))).toEqual({ names: ['note'], complete: false });
    expect(labels.read(target, app)).toBeNull();
    expect(labels.read(target, 'app.kubernetes.io/name-extra')).toBe('Canary');
    expect(labels.read(target, 'unreported')).toBeUndefined();
    expect(annotations.read(target, lastApplied)).toBeNull();
    expect(annotations.read(target, 'note')).toBe(true);
    expect(annotations.read(target, 'unreported')).toBeUndefined();

    const unreported = withOmissions(['/metadata/labels/app.kubernetes.io~1name'], { metadata: { name: 'api' } });
    expect(keySnapshot(labels.keys(unreported))).toEqual({ names: [], complete: false });
    expect(labels.read(unreported, app)).toBeNull();
    expect(labels.read(unreported, 'release')).toBeUndefined();

    const omittedMap = withOmissions(['/metadata/labels']);
    expect(labels.read(omittedMap, 'unreported')).toBeNull();
    expect(labels.keys(omittedMap)).toBeNull();
    expect(keySnapshot(annotations.keys(omittedMap))).toEqual({ names: [lastApplied, 'note'], complete: true });
    expect(labels.read(withOmissions(['/metadata']), app)).toBeNull();
  });

  it('ignores even retained entries if descendant coverage withholds them', () => {
    const target = withOmissions([
      '/metadata/labels/app.kubernetes.io~1name/nested',
      '/metadata/annotations/kubectl.kubernetes.io~1last-applied-configuration/nested',
    ]);
    expect(keySnapshot(labels.keys(target))).toEqual({
      names: ['app.kubernetes.io/name-extra', 'release'],
      complete: false,
    });
    expect(keySnapshot(annotations.keys(target))).toEqual({ names: ['note'], complete: false });
    expect(labels.read(target, app)).toBeNull();
    expect(annotations.read(target, lastApplied)).toBeNull();
  });

  it('does not confuse an escaped tilde with an escaped slash', () => {
    // ~01 describes a literal ~1, not the slash in the selected key.
    const escapedSibling = withOmissions(['/metadata/labels/app.kubernetes.io~01name']);
    expect(keySnapshot(labels.keys(escapedSibling))).toEqual({
      names: [app, 'app.kubernetes.io/name-extra', 'release'],
      complete: false,
    });
    expect(labels.read(escapedSibling, app)).toBe('Shop-API');
  });

  it('does not infer absence from unknown coverage or an invalid omission pointer', () => {
    for (const coverage of [
      { kind: 'unknown', paths: [] },
      { kind: 'partial', paths: [] },
      { kind: 'partial', paths: [''] },
      { kind: 'partial', paths: ['metadata/labels'] },
      { kind: 'partial', paths: ['/metadata/labels/app.kubernetes.io~2name'] },
      { kind: 'complete', paths: ['/metadata/labels'] },
    ]) {
      const target = withRecord(object, { coverage });
      expect(labels.keys(target)).toBeNull();
      expect(labels.read(target, 'unreported')).toBeNull();
      expect(annotations.read(target, 'unreported')).toBeNull();
    }
  });

  it('hides malformed key candidates and does not read from the map prototype', () => {
    const invalid = ['__proto__', '/name', 'two/slash/key', 'line\n', 'a'.repeat(64)];
    const value = { kind: 'string', value: 'owner' } as const;
    const entries = Object.fromEntries<Value>([
      ...invalid.map((key) => [key, value] as const),
      ['Team_Name', value],
      ['bad-value', { kind: 'string', value: 'not a label value' }],
    ]);
    Object.setPrototypeOf(entries, {
      get inherited(): never {
        throw new Error('Inherited entry was read');
      },
    });
    const target = withTaggedMetadata({
      name: { kind: 'string', value: 'api' },
      labels: { kind: 'map', value: entries },
      annotations: { kind: 'map', value: entries },
    });
    const labelNames = keySnapshot(labels.keys(target))?.names;
    const annotationNames = keySnapshot(annotations.keys(target))?.names;
    expect(labelNames).not.toContain('inherited');
    expect(annotationNames).not.toContain('inherited');
    expect(labelNames?.filter((key) => labels.keyMode(key) !== 'hidden')).toEqual(['Team_Name', 'bad-value']);
    expect(annotationNames?.filter((key) => annotations.keyMode(key) !== 'hidden')).toEqual(['Team_Name', 'bad-value']);
    expect(labels.read(target, 'inherited')).toBeUndefined();
    expect(annotations.read(target, 'inherited')).toBeUndefined();
    expect(labels.read(target, 'bad-value')).toBeNull();
    for (const key of invalid) {
      expect(labels.keyMode(key)).toBe('hidden');
      expect(annotations.keyMode(key)).toBe('hidden');
      expect(labels.read(target, key)).toBeNull();
      expect(annotations.read(target, key)).toBeNull();
    }
  });

  it('validates annotation names like Kubernetes without changing the literal key', () => {
    const upperPrefix = 'EXAMPLE.io/Owner';
    const dottedI = 'example.com/İD';
    const kelvin = 'K8s.example/owner';
    const target = row({
      metadata: { name: 'api', annotations: { [upperPrefix]: '', [dottedI]: '', [kelvin]: '' } },
    });
    expect(keySnapshot(annotations.keys(target))).toEqual({
      names: [upperPrefix, dottedI, kelvin],
      complete: true,
    });
    for (const key of [upperPrefix, dottedI, kelvin]) {
      expect(annotations.keyMode(key)).toBe('presence');
      expect(labels.keyMode(key)).toBe('hidden');
      expect(annotations.read(target, key)).toBe(true);
    }
    expect(annotations.read(target, 'example.com/id')).toBeUndefined();
    expect(annotations.read(target, 'example.io/Owner')).toBeUndefined();
    expect(annotations.read(target, 'k8s.example/owner')).toBeUndefined();
    expect(annotations.keyMode('example.com/i\u0307d')).toBe('hidden');
  });

  it('defers key enumeration and lets a capped scan stop before later keys', () => {
    const value = { kind: 'string', value: '' } as const;
    let enumerations = 0;
    const entries = new Proxy({ _invalid: value, first: value, tail: value }, {
      ownKeys(target) {
        enumerations += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === 'tail') throw new Error('The consumer did not request the tail');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const target = withTaggedMetadata({
      name: { kind: 'string', value: 'api' },
      annotations: { kind: 'map', value: entries },
    });
    const keys = annotations.keys(target);
    if (keys === null) throw new Error('Expected readable keys');
    expect(keys.complete).toBe(true);
    expect(annotations.read(target, 'first')).toBe(true);
    expect(enumerations).toBe(0);

    const taken: string[] = [];
    for (const key of keys.names) {
      taken.push(key);
      break;
    }
    expect(taken).toEqual(['_invalid']);
    expect(enumerations).toBe(1);
  });

  it('does not open idle maps or touch sibling label and annotation payloads', () => {
    let labelMaps = 0;
    let annotationMaps = 0;
    const target = withTaggedMetadata({
      name: { kind: 'string', value: 'api' },
      get labels(): Value {
        labelMaps += 1;
        return {
          kind: 'map',
          value: {
            team: { kind: 'string', value: 'web' },
            get sibling(): never {
              throw new Error('Unrequested label value was read');
            },
          },
        };
      },
      get annotations(): Value {
        annotationMaps += 1;
        return {
          kind: 'map',
          value: {
            get [lastApplied](): never {
              throw new Error('Last-applied manifest was read');
            },
            get note(): never {
              throw new Error('Annotation payload was read');
            },
          },
        };
      },
    });
    expect(podSearchText(target)).toBe('api');
    expect([labelMaps, annotationMaps]).toEqual([0, 0]);
    expect(keySnapshot(labels.keys(target))).toEqual({ names: ['sibling', 'team'], complete: true });
    expect(labels.read(target, 'team')).toBe('web');
    expect(annotationMaps).toBe(0);
    expect(keySnapshot(annotations.keys(target))).toEqual({ names: [lastApplied, 'note'], complete: true });
    expect(annotations.read(target, lastApplied)).toBe(true);
    expect(annotations.read(target, 'note')).toBe(true);
    expect(annotations.read(target, 'missing')).toBeUndefined();
  });
});

describe('the cells', () => {
  const cell = (id: string, target = running) =>
    podDefinition.fields.find((field) => field.id === id)!.display(target, detailTarget);

  it('shows the name as text, Ready as mono text, and Restarts grouped', () => {
    expect(cell('name')).toEqual({ kind: 'text', text: 'cart-api-86bf766589-78whc' });
    expect(cell('ready')).toEqual({ kind: 'text', text: '2/2', mono: true });
    expect(cell('restarts')).toEqual({ kind: 'text', text: '1,234', mono: true });
  });

  it('draws the status with its role, and a word without a role as plain text', () => {
    expect(cell('status')).toEqual({
      kind: 'status',
      label: 'Running',
      role: 'running',
    });
    const gated = row({
      metadata: { name: 'g' },
      status: {
        phase: 'Pending',
        conditions: [{ type: 'PodScheduled', status: 'False', reason: 'SchedulingGated' }],
      },
    });

    expect(cell('status', gated)).toEqual({ kind: 'text', text: 'SchedulingGated' });
  });

  it('shows the age in one unit, and the absolute time for the tip', () => {
    expect(cell('age')).toEqual({
      kind: 'age',
      at: Date.UTC(2026, 9, 30, 20, 0, 0),
    });
  });

  it('shows the node, and the address as mono text', () => {
    expect(cell('node')).toEqual({ kind: 'text', text: 'node-1' });
    expect(cell('ip')).toEqual({ kind: 'text', text: '10.244.0.6', mono: true });
  });

  it('shows regular and init container states, the controlling owner and the QoS class', () => {
    const target = row({
      metadata: {
        namespace: 'checkout',
        ownerReferences: [
          { kind: 'ConfigMap', name: 'other' },
          { kind: 'ReplicaSet', name: 'cart-api', controller: true },
        ],
      },
      spec: { containers: [{ name: 'app' }], initContainers: [{ name: 'setup' }] },
      status: {
        qosClass: 'Burstable',
        containerStatuses: [{ name: 'app', ready: false, state: { running: {} } }],
        initContainerStatuses: [{ name: 'setup', state: { terminated: { reason: 'Completed' } } }],
      },
    });

    expect(cell('containers', target)).toEqual({
      kind: 'text',
      text: 'app, setup',
      tip: 'app (app): Running, not ready; setup (init): Completed',
    });
    expect(cell('controlledBy', target)).toEqual({
      kind: 'ref',
      to: detailTarget({ kind: 'ReplicaSet', name: 'cart-api', namespace: target.namespace }),
      text: 'ReplicaSet/cart-api',
    });
    expect(cell('qos', target)).toEqual({ kind: 'text', text: 'Burstable' });
    const sort = (id: string) =>
      podDefinition.fields.find((field) => field.id === id)!.sortValue(target);
    expect([sort('containers'), sort('controlledBy'), sort('qos')]).toEqual([
      'app, setup',
      'ReplicaSet/cart-api',
      'Burstable',
    ]);
  });

  it('shows a dash with its reason where a value is missing, never 0 or an invented word (ch13 D7)', () => {
    for (const id of [
      'ready',
      'status',
      'restarts',
      'age',
      'node',
      'ip',
      'containers',
      'controlledBy',
      'qos',
    ]) {
      const missing = cell(id, bare);

      expect(missing.kind, id).toBe('none');
      expect(missing, id).toMatchObject({ reason: expect.stringMatching(/\S/) as string });
    }
  });
});
