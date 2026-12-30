import type { MenuItem } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { accessorOf } from '../connectionSettings.testing';
import { RESOURCES } from '../metrics/words';

import { nothingAsked, unnamedReads, watched } from './bodyReads';
import { listReads, type KindDefinition, type KindRow } from './definition';
import { deletionInProgress } from './delete';
import { useRowActions } from './rowActions';
import { cut, objectsOf, recordOf, type Captured } from './objects.testing';

import { PAGED_KINDS } from './index';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({ ...(await load<typeof runtime>()), extensionRootOf: () => ({}), runAction: vi.fn(), callAction: vi.fn() }));

// The host sends a list only the fields that its kind says it reads (`KindDefinition.reads`). A field that a column, the search, a filter or a row's menu reads and the kind does not name would look, on every object, like one that the
// object does not have. So each kind is read here over the objects of a real API server through a body that notes what is asked of it, whether the object has it or not.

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

describe.each(PAGED_KINDS.map((kind) => [kind.kind, kind] as const))('the list of %s', (_, kind) => {
  const named = listReads(kind);
  const objects = objectsOf(kind.identity.resource);
  const asked = nothingAsked();
  for (const object of objects) {
    readAsTheList(kind, recordOf(kind, object, watched(object, asked)));
  }

  it('names no more fields than the host takes', () => {
    expect(named.length).toBeLessThanOrEqual(64);
    expect(new Set(named).size).toBe(named.length);
  });

  it('names every field that it reads', () => {
    expect(objects.length).toBeGreaterThan(0);
    expect(unnamedReads(asked, named)).toEqual([]);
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
