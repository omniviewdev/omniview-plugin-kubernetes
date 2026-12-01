import { useMemo, useState } from 'react';

import { isObject } from '../../kinds/object';

import { readDocument } from './schema';
import { changeIn, useStored, type Admission, type Kind } from './store';

// The columns of the table of all the connections, `table.v1`: `{ version: 1, columns: [{ id, hidden? }] }`, by the rule of `schema.ts`. An entry is the person's choice for one column (`hidden: true` leaves it out, `false` shows it); a column with no choice
// has its default and its place in the table's own order, so a column a later build adds appears as that build says, and an entry for one this build does not have is carried as it was. The writer adds at most one entry for each column of this build.

export const TABLE_KEY = 'table.v1';
const VERSION = 1;

export type TableV1 = {
  /** The `columns` member as stored: what this build cannot read (no object, no id, no choice) stays where it was. */
  readonly stored: readonly unknown[];
  /** The choices it reads, by column: whether the person hides it. The first entry of an id counts. */
  readonly hidden: ReadonlyMap<string, boolean>;
  readonly carried: Readonly<Record<string, unknown>>;
};

const isChoice = (item: unknown): item is { readonly id: string; readonly hidden: boolean } => isObject(item) && typeof item.id === 'string' && typeof item.hidden === 'boolean';

function make(carried: Readonly<Record<string, unknown>>, stored: readonly unknown[]): TableV1 {
  const hidden = new Map<string, boolean>();
  for (const item of stored) {
    if (isChoice(item) && !hidden.has(item.id)) {
      hidden.set(item.id, item.hidden);
    }
  }

  return { stored, hidden, carried };
}

export const EMPTY: TableV1 = make({}, []);

export function admit(value: unknown): Admission<TableV1> {
  const read = readDocument(value, 'columns', VERSION);
  return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved table layout was written by a newer version of this plugin, so it is not shown and cannot be changed here.',
  malformed: 'Your saved table layout could not be read, so it is not shown and cannot be changed.',
};

export const documentOf = ({ stored, carried }: TableV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, columns: stored });

export type Operation = (current: TableV1) => TableV1 | string;

/** Writes the choice for one column into its entry as it is now, keeping every member that entry has besides, or into a new entry after the others. Already so: nothing to change. */
export const setHidden =
  (id: string, hidden: boolean): Operation =>
  (current) => {
    if (current.hidden.get(id) === hidden) {
      return current;
    }

    const at = current.stored.findIndex((item) => isChoice(item) && item.id === id);
    const was = current.stored[at];
    return make(current.carried, isChoice(was) ? current.stored.map((item, index) => (index === at ? { ...was, hidden } : item)) : [...current.stored, { id, hidden }]);
  };

/** Forgets the choices for these columns (the ones this build has), so that each goes back to its default; an entry of another column stays. Nothing chosen: nothing to change. */
export const forget =
  (ids: readonly string[]): Operation =>
  (current) =>
    ids.some((id) => current.hidden.has(id)) ? make(current.carried, current.stored.filter((item) => !(isChoice(item) && ids.includes(item.id)))) : current;

const kind: Kind<TableV1> = { admit, written: documentOf, refusal: () => undefined, unreadable: UNREADABLE, tooLarge: 'Your saved table layout is too large to change. Reset it to start again.' };

/**
 * What the person's choices make of a catalog of columns, in its own order. A column that has a `choice` is the person's to show or hide (`choice` is whether it starts shown) and one that has none is always there, and so is the one the table is `sorted` by
 * (the kit's table sorts by a column it draws: one that is hidden would leave the order stale, then drop it): the ones offered, which of those are shown, the columns to draw, and whether the layout is not the default.
 */
export function layoutOf<Column extends { readonly id: string; readonly choice?: boolean }>(catalog: readonly Column[], hidden: ReadonlyMap<string, boolean>, sorted: string) {
  const offered = catalog.filter((column) => column.choice !== undefined);
  const shown = offered.filter((column) => column.id === sorted || !(hidden.get(column.id) ?? !column.choice));
  return { offered, shown: shown.map((column) => column.id), columns: catalog.filter((column) => column.choice === undefined || shown.includes(column)), custom: offered.some((column) => shown.includes(column) !== column.choice) };
}

/** What a page has of the layout. Where the host keeps no saved data it is the page's own for as long as the page lives, and the chooser still works. */
export type Layout = {
  readonly hidden: ReadonlyMap<string, boolean>;
  /** The first read of the saved layout has not answered. */
  readonly loading: boolean;
  /** Why the saved layout is not shown and cannot be changed: it is of a later version, or not the shape of this one. */
  readonly sentence: string | undefined;
  /** Saves the choice for one column, or forgets the choices for these: the sentence of why it did not come to be, else nothing. */
  readonly choose: (id: string, hidden: boolean) => Promise<string | undefined>;
  readonly reset: (ids: readonly string[]) => Promise<string | undefined>;
};

export function useLayout(plugin: string): Layout {
  const { store, snapshot } = useStored(plugin, TABLE_KEY);
  const [session, setSession] = useState<ReadonlyMap<string, boolean>>(EMPTY.hidden);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  return useMemo<Layout>(() => {
    if (store === undefined) {
      return {
        hidden: session,
        loading: false,
        sentence: undefined,
        choose: (id, hidden) => {
          setSession((now) => new Map(now).set(id, hidden));
          return Promise.resolve(undefined);
        },
        reset: () => {
          setSession(EMPTY.hidden);
          return Promise.resolve(undefined);
        },
      };
    }

    return {
      hidden: admitted.kind === 'ready' ? admitted.document.hidden : EMPTY.hidden,
      loading: snapshot.phase === 'loading',
      sentence: admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : undefined,
      choose: (id, hidden) => changeIn(store, kind, setHidden(id, hidden)),
      reset: (ids) => changeIn(store, kind, forget(ids)),
    };
  }, [store, session, admitted, snapshot.phase]);
}
