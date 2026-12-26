import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { RESOURCES } from '../metrics/words';

import { listReads, type KindDefinition, type KindRow } from './definition';
import { deletionInProgress } from './delete';
import { hostRecord, type Capture } from './testing';

import { KINDS } from './index';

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

/** The objects of the kind's fixtures, which an API server served. */
function objectsOf(page: string): readonly Captured[] {
  const directory = path.join(import.meta.dirname, page, 'fixtures');
  return readdirSync(directory).filter((file) => file.endsWith('-table.json')).flatMap((file) => {
    const { captures } = JSON.parse(readFileSync(path.join(directory, file), 'utf8')) as { captures: ReadonlyArray<Omit<Capture, 'rows'> & { readonly rows: ReadonlyArray<{ readonly object: Captured }> }> };
    return captures.flatMap(({ rows }) => rows.map(({ object }) => object));
  });
}

/** The object as a list holds it: under the incarnation of its own uid, which a row's menu asks for. */
function recordOf(kind: KindDefinition<KindRow>, object: Captured, body?: unknown): HostRecord {
  const made = hostRecord(object, undefined, kind.type);
  if (object.metadata.uid !== undefined) {
    made.record.reference.incarnation = object.metadata.uid;
  }

  return body === undefined ? made : { ...made, record: { ...made.record, body: body as HostRecord['record']['body'] } };
}

const within = (pointer: string, root: string) => pointer === root || pointer.startsWith(`${root}/`);

describe.each(KINDS.map((kind) => [kind.kind, kind] as const))('the list of %s', (_, kind) => {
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

describe.each(KINDS.filter(({ list }) => list.rowOutlet !== undefined).map((kind) => [kind.kind, kind] as const))('the row menu of %s', (_, kind) => {
  it('is the same from the fields that the list names', () => {
    for (const object of objectsOf(kind.identity.resource)) {
      const menuOf = (body?: unknown) => kind.list.rowOutlet?.(kind.model.row(recordOf(kind, object, body)));
      const whole = menuOf();
      expect(whole).toBeDefined();
      expect(menuOf(cut(object, listReads(kind)))).toEqual(whole);
    }
  });
});
