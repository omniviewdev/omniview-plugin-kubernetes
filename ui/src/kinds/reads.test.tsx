import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { MenuItem } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { accessorOf } from '../connectionSettings.testing';
import { RESOURCES } from '../metrics/words';

import { listReads, type KindDefinition, type KindRow } from './definition';
import { deletionInProgress } from './delete';
import { useRowActions } from './rowActions';
import { hostRecord, type Capture } from './testing';

import { PAGED_KINDS } from './index';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({ ...(await load<typeof runtime>()), extensionRootOf: () => ({}), runAction: vi.fn(), callAction: vi.fn() }));

// The host sends a list only the fields that its kind says it reads (`KindDefinition.reads`). A field that a column, the search, a filter or a row's menu reads and the kind does not name would look, on every object, like one that the
// object does not have. So each kind is read here over the objects of a real API server through a body that notes what is asked of it, whether the object has it or not.

/** What was asked of a body, as pointers: the members that were read, and the maps whose names were. */
type Asked = { readonly members: Set<string>; readonly names: Set<string> };

const step = (name: string): string => name.replaceAll('~', '~0').replaceAll('/', '~1');

function recorded(value: unknown, at: string, asked: Asked): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }

  const list = Array.isArray(value);
  const read = (name: string | symbol): string | undefined => (typeof name !== 'string' || (list && !/^\d+$/.test(name)) || (!list && name in Object.prototype) ? undefined : `${at}/${list ? '*' : step(name)}`);
  const note = (name: string | symbol) => {
    const pointer = read(name);
    if (pointer !== undefined) {
      asked.members.add(pointer);
    }
  };
  return new Proxy(value, {
    get: (target, name, receiver) => {
      note(name);
      const member: unknown = Reflect.get(target, name, receiver);
      return recorded(member, read(name) ?? at, asked);
    },
    has: (target, name) => {
      note(name);
      return Reflect.has(target, name);
    },
    getOwnPropertyDescriptor: (target, name) => {
      note(name);
      return Reflect.getOwnPropertyDescriptor(target, name);
    },
    ownKeys: (target) => {
      asked.names.add(at);
      return Reflect.ownKeys(target);
    },
  });
}

/** Reads a record as its list does: the row, what each column shows and sorts by, what its usage is measured against, the search, the filters and whether the object is going away. */
function readAsTheList<TRow extends KindRow>(kind: KindDefinition<TRow>, record: HostRecord): TRow {
  const row = kind.model.row(record);
  kind.model.searchText(row);
  for (const field of kind.fields) {
    field.sortValue(row);
    field.display(row);
  }

  for (const { id } of RESOURCES) {
    kind.metrics?.references(row, id);
  }

  kind.list.identity.tail(row);
  deletionInProgress(record);
  for (const field of kind.list.filters.fields) {
    if (field.kind === 'keyed') {
      for (const name of field.keys(row)?.names ?? []) {
        field.read(row, name);
      }
    } else {
      field.read(row);
    }
  }

  return row;
}

/** The part of a value at the pointers, as the host cuts it: each map and list on the way to a pointer stays, and a list keeps an element for each of its own. */
function cut(value: unknown, pointers: readonly string[]): unknown {
  if (pointers.includes('') || typeof value !== 'object' || value === null) {
    return pointers.includes('') ? value : undefined;
  }

  const below = (name: string) => pointers.flatMap((pointer) => (pointer === `/${name}` || pointer.startsWith(`/${name}/`) ? [pointer.slice(name.length + 1)] : []));
  if (Array.isArray(value)) {
    return value.map((element) => (typeof element === 'object' ? cut(element, below('*')) : cut(element, below('*')) ?? null));
  }

  return Object.fromEntries(Object.entries(value).flatMap(([name, member]) => {
    const inside = below(step(name));
    const kept = inside.length === 0 ? undefined : cut(member, inside);
    return kept === undefined ? [] : [[name, kept]];
  }));
}

type Captured = { readonly metadata: { readonly uid?: string } };

const container = (name: string, state: object, more: object = {}) => ({ name, containerID: `containerd://${name}`, restartCount: 1, ready: true, state, ...more });
const crashed = { terminated: { exitCode: 1, reason: 'Error' } };
const conditions = [{ type: 'Ready', status: 'False', reason: 'Pending' }, { type: 'Issuing', status: 'True' }];

/** Objects that no fixture has: of cert-manager's kinds, which the API server of the fixtures does not serve, and those that a row's menu says more of. */
const MADE: Readonly<Record<string, readonly Captured[]>> = {
  certificates: [{ metadata: { name: 'c', namespace: 'shop', uid: 'c' }, spec: { secretName: 'web-tls', issuerRef: { name: 'ca', kind: 'ClusterIssuer', group: 'cert-manager.io' } }, status: { notAfter: '2027-01-30T10:00:00Z', conditions } } as Captured],
  certificaterequests: [
    { metadata: { name: 'r', namespace: 'shop', uid: 'r', resourceVersion: '7' }, spec: { username: 'jane', issuerRef: { name: 'ca', kind: 'Issuer', group: 'cert-manager.io' } }, status: { conditions } } as Captured,
    { metadata: { name: 's', namespace: 'shop', uid: 's' }, spec: { username: 'jane', issuerRef: { name: 'ca' } }, status: { certificate: 'LS0t', conditions: [{ type: 'Approved', status: 'True' }] } } as Captured,
  ],
  certificatesigningrequests: [{ metadata: { name: 'q', uid: 'q', resourceVersion: '7' }, spec: { username: 'jane', signerName: 'example.com/a' }, status: {} } as Captured],
  // One whose Pods are only on nodes that it no longer selects, and Jobs that each count is of.
  daemonsets: [{ metadata: { name: 'agent', namespace: 'shop', uid: 'd' }, status: { desiredNumberScheduled: 0, currentNumberScheduled: 0, numberMisscheduled: 1 } } as Captured],
  jobs: ['active', 'succeeded', 'failed', 'terminating'].map((count) => ({ metadata: { name: 'once', namespace: 'shop', uid: count }, status: { [count]: 1 } } as Captured)),
  pods: ['hostPID', 'hostNetwork', 'hostIPC'].map((shared) => ({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'web', namespace: 'shop', uid: shared },
    spec: { [shared]: true, containers: [{ name: 'app' }, { name: 'agent' }, { name: 'late' }], initContainers: [{ name: 'setup' }, { name: 'retry' }], ephemeralContainers: [{ name: 'debugger-1' }, { name: 'debugger-2' }] },
    status: {
      phase: 'Running',
      containerStatuses: [container('app', { running: {} }), container('agent', { waiting: { reason: 'CrashLoopBackOff' } }, { lastState: crashed }), container('late', { waiting: { reason: 'PodInitializing' } })],
      initContainerStatuses: [container('setup', { terminated: { exitCode: 0, reason: 'Completed' } }), container('retry', { waiting: { reason: 'CrashLoopBackOff' } }, { lastState: crashed })],
      ephemeralContainerStatuses: [container('debugger-1', { running: {} }), container('debugger-2', crashed)],
    },
  } as Captured)),
};

/** The objects of the kind's fixtures, which an API server served, and those made here. */
function objectsOf(page: string): readonly Captured[] {
  return [...served(page), ...(MADE[page] ?? [])];
}

function served(page: string): readonly Captured[] {
  if (page === 'certificates' || page === 'certificaterequests') {
    return [];
  }

  const directory = path.join(import.meta.dirname, page, 'fixtures');
  return readdirSync(directory).filter((file) => file.endsWith('-table.json')).flatMap((file) => {
    const { captures } = JSON.parse(readFileSync(path.join(directory, file), 'utf8')) as { captures: ReadonlyArray<Omit<Capture, 'rows'> & { readonly rows: ReadonlyArray<{ readonly object: Captured }> }> };
    return captures.flatMap(({ rows }) => rows.map(({ object }) => object));
  });
}

/** The object as a list holds it: under the incarnation of its own uid, which a row's menu asks for. */
function recordOf(kind: KindDefinition<KindRow>, object: Captured, body?: unknown): HostRecord {
  const made = hostRecord(object, object.metadata.uid, kind.type);
  if (object.metadata.uid !== undefined) {
    made.record.reference.incarnation = object.metadata.uid;
  }

  return body === undefined ? made : { ...made, record: { ...made.record, body: body as HostRecord['record']['body'] } };
}

const within = (pointer: string, root: string) => pointer === root || pointer.startsWith(`${root}/`);

describe.each(PAGED_KINDS.map((kind) => [kind.kind, kind] as const))('the list of %s', (_, kind) => {
  const named = listReads(kind);
  const objects = objectsOf(kind.identity.resource);
  const asked: Asked = { members: new Set(), names: new Set() };
  for (const object of objects) {
    readAsTheList(kind, recordOf(kind, object, recorded(object, '', asked)));
  }

  it('names no more fields than the host takes', () => {
    expect(named.length).toBeLessThanOrEqual(64);
    expect(new Set(named).size).toBe(named.length);
  });

  it('names every field that it reads', () => {
    expect(objects.length).toBeGreaterThan(0);
    // A map or a list on the way to a named field is there when the object has it. Its names are not: only those of a map that is named whole.
    const unnamed = [...asked.members].filter((pointer) => !named.some((root) => within(pointer, root) || within(root, pointer)));
    const cutShort = [...asked.names].filter((pointer) => !named.some((root) => within(pointer, root)));
    expect({ unnamed, cutShort }).toEqual({ unnamed: [], cutShort: [] });
  });
});

/** The kinds whose Logs finds its pods by the workload's selector. The plugin takes it, with the UID, from the data that the session sends where the person may not get the workload, and that data is the row's object. */
const SELECTING = ['deployments', 'statefulsets', 'daemonsets', 'replicasets', 'jobs'];

describe.each(PAGED_KINDS.filter((kind) => SELECTING.includes(kind.identity.resource)).map((kind) => [kind.kind, kind] as const))('what the Logs of a row of %s sends', (_, kind) => {
  it('has the UID and the selector of the object', () => {
    const objects = objectsOf(kind.identity.resource) as ReadonlyArray<Captured & { readonly spec?: { readonly selector?: unknown } }>;
    expect(objects.some((object) => object.spec?.selector !== undefined)).toBe(true);
    for (const object of objects) {
      const sent = cut(object, listReads(kind)) as typeof object;
      expect([sent.metadata.uid, sent.spec?.selector]).toEqual([object.metadata.uid, object.spec?.selector]);
    }
  });
});

/** All that a person can come to from the row's own items: each item, and what the press of it asks of the host or shows. */
async function menuOf(kind: KindDefinition<KindRow>, record: HostRecord): Promise<unknown> {
  const said: unknown[] = [];
  const told = (what: string) => (...given: readonly unknown[]) => {
    // The record goes to the host as it is, which knows the object by its key.
    said.push([what, JSON.parse(JSON.stringify(given, (name, value: unknown) => (name === 'record' && typeof value === 'object' && value !== null && 'body' in value ? { ...value, body: undefined } : value))) as unknown]);
    return Promise.resolve();
  };
  // The name of a terminal and of a debug container.
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000');
  const answer = runtime.jsonToValue({ approve: true, add: true, shell: true });
  // What was read of the cluster is remembered for the next menu of the object, so it is not told.
  vi.mocked(runtime.callAction).mockResolvedValue(answer);
  vi.mocked(runtime.runAction).mockImplementation(async ({ request }) => {
    await told('run')(request);
    return { status: 'ok', value: answer };
  });
  const page = { plugin: 'kubernetes', connection: record.route.connection, scope: 'kind', panel: { logs: { open: told('logs') }, terminal: { open: told('terminal') } }, settings: accessorOf().accessor, current: () => ({ record }) };
  const mounted = renderHook(() => useRowActions(kind.type, page));
  render(<>{mounted.result.current.layer}</>);
  const items = () => kind.list.rowMenu?.(kind.model.row(record)) ?? [];
  // What a menu asks the cluster when it is first made is answered before it is read.
  items();
  await act(async () => { await Promise.resolve(); });
  const press = async (item: MenuItem): Promise<void> => {
    if (item.kind === 'action' && item.disabled === undefined) {
      await act(async () => {
        item.onSelect();
        await new Promise((resolve) => { setTimeout(resolve); });
      });
      said.push(document.body.textContent);
    } else if (item.kind === 'group' || item.kind === 'submenu') {
      for (const inside of item.items) {
        await press(inside);
      }
    }
  };
  const menu = items();
  for (const item of menu) {
    await press(item);
  }

  cleanup();
  return { menu: JSON.parse(JSON.stringify(menu)) as unknown, said };
}

afterEach(() => { vi.restoreAllMocks(); });

describe.each(PAGED_KINDS.filter(({ list }) => list.rowMenu !== undefined).map((kind) => [kind.kind, kind] as const))('what a row of %s opens', (_, kind) => {
  it('is the same from the fields that the list names', async () => {
    for (const object of objectsOf(kind.identity.resource)) {
      const whole = await menuOf(kind, recordOf(kind, object));
      expect(await menuOf(kind, recordOf(kind, object, cut(object, listReads(kind))))).toEqual(whole);
    }
  });
});
