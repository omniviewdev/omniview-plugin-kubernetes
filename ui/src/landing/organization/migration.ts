import type { PluginData } from '@omniviewdev/runtime/ui/v1';

import { isObject } from '../../kinds/object';

import { readRecordDocument } from './schema';
import { changeIn, type Admission, type Kind } from './store';

// The record of the import from the previous version, `migration.v1`: `{ version: 1, dismissed?: true, at?: ms, imported: { connections: { "<old id>": ["pin", …] } } }`, by the rule of `schema.ts`. `imported` is what the import added, by the OLD id (a context name; for the mark `folder`, a folder's id: the marks tell the kinds apart) and one mark for each kind of thing, and never a name the person wrote: what is in it is never added again, so a pin the person removes afterwards does not come back. A later kind adds a mark, or a member beside `connections`.
// `dismissed` is "Do not ask again"; `at` is when an import last wrote, after which the offer is not made again (the header's item stays).

export const MIGRATION_KEY = 'migration.v1';
const VERSION = 1;

export type MigrationV1 = {
  /** The `imported` member as stored, and every other member of the document but its version as stored. */
  readonly imported: Readonly<Record<string, unknown>>;
  readonly carried: Readonly<Record<string, unknown>>;
  /** The marks of each old id that has some. */
  readonly marks: ReadonlyMap<string, readonly unknown[]>;
  readonly dismissed: boolean;
  readonly done: boolean;
};

function make(carried: Readonly<Record<string, unknown>>, imported: Readonly<Record<string, unknown>>): MigrationV1 {
  const { connections } = imported;
  const marks = new Map(Object.entries(isObject(connections) ? connections : {}).flatMap(([id, held]) => (Array.isArray(held) ? [[id, held as readonly unknown[]] as const] : [])));
  return { imported, carried, marks, dismissed: carried.dismissed === true, done: typeof carried.at === 'number' };
}

export const EMPTY: MigrationV1 = make({}, {});

/** `connections`, where there is one, is a record of lists; any other shape is not this version's. */
export function admit(value: unknown): Admission<MigrationV1> {
  const read = readRecordDocument(value, 'imported', VERSION);
  if (read.kind === 'unreadable') {
    return read;
  }

  if (read.kind === 'empty') {
    return { kind: 'ready', document: EMPTY };
  }

  const { connections = {} } = read.held;
  return isObject(connections) && Object.values(connections).every(Array.isArray) ? { kind: 'ready', document: make(read.carried, read.held) } : { kind: 'unreadable', why: 'malformed' };
}

export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved import record was written by a newer version of this plugin, so it cannot be changed here.',
  malformed: 'Your saved import record could not be read, so it cannot be changed.',
};

export const documentOf = ({ imported, carried }: MigrationV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, imported });

export type Operation = (current: MigrationV1) => MigrationV1 | string;

/** "Do not ask again": `dismissed` and nothing else. Already so: nothing to change. */
export const dismiss: Operation = (current) => (current.dismissed ? current : make({ ...current.carried, dismissed: true }, current.imported));

/** Records that the import gave old ids marks, one kind each (`[mark, old ids]`), and when (`at`: not given, the record is not dated, and the offer is still to be made). Each id has its marks already: nothing to change. An old id is only ever a key (it can be `__proto__`), never a property assigned on an object. */
export const recorded =
  (given: ReadonlyArray<readonly [mark: string, ids: readonly string[]]>, at?: number): Operation =>
  (current) => {
    const fresh = given.flatMap(([mark, ids]) => [...new Set(ids)].filter((id) => !current.marks.get(id)?.includes(mark)).map((id) => [id, mark] as const));
    if (fresh.length === 0) {
      return current;
    }

    const marks = new Map(current.marks);
    for (const [id, mark] of fresh) {
      marks.set(id, [...(marks.get(id) ?? []), mark]);
    }

    return make(at === undefined ? current.carried : { ...current.carried, at }, { ...current.imported, connections: Object.fromEntries(marks) });
  };

/** Every operation, by name: `migration.test.ts` makes each one over a record full of what this build does not know and holds it to returning that as it was. */
export const operations = { dismiss, recorded } as const;

const kind: Kind<MigrationV1> = { admit, written: documentOf, refusal: () => undefined, unreadable: UNREADABLE, tooLarge: 'Your saved import record is too large to add to.' };

/** A change of the record (`changeIn`). */
export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, kind, operation);
