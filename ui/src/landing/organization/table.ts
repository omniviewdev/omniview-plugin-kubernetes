import type { DataTableLayout } from '@omniviewdev/kit';
import type { ColumnLayoutsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, useMemo, useRef } from 'react';

import { useColumnLayout, type ColumnLayoutState } from '../../columnLayout';
import { isObject } from '../../kinds/object';

import { readDocument } from './schema';
import { changeIn, useStored, type Admission, type Kind } from './store';

// What the table of all the connections kept of its columns before the host kept the columns of every table, `table.v1`: `{ version: 1, columns: [{ id, hidden? }] }`, by the rule of `schema.ts`. An entry is the person's choice for one column
// (`hidden: true` leaves it out, `false` shows it); a column with no choice has its default. The picker that wrote it could only hide and show, so the document has no order and no width.
//
// It is READ, once, to be moved: the host's store of the columns a person chose (`context.columns`) holds them now, with the order and the widths the chooser gives, and nothing writes this document but the one operation that says it was moved (`migrated`, a
// member this build adds inside version 1: a build that does not know it carries it, as every member it does not know). Without that mark a person who resets the columns would find the old choices come back, for the host takes a list that says nothing out of
// its document and the page could not tell that from a list that was never moved. What is in `columns` is never changed or dropped, so a build that reads it still can.

export const TABLE_KEY = 'table.v1';
const VERSION = 1;

/** The columns this document could hold a choice for, in the table's own order: the ones the picker offered, which no build adds to. The connection and its buttons were never the person's to choose, and nothing else is read. */
const LEGACY = ['status', 'version', 'region', 'platform', 'environment', 'pinned', 'tags', 'folders', 'opened'] as const;

export type TableV1 = {
  /** The `columns` member as stored: what this build cannot read (no object, no id, no choice) stays where it was. */
  readonly stored: readonly unknown[];
  /** The choices it reads, by column: whether the person hides it. The first entry of an id counts. */
  readonly hidden: ReadonlyMap<string, boolean>;
  /** The choices were moved to the host's store. */
  readonly migrated: boolean;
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

  return { stored, hidden, migrated: carried.migrated === true, carried };
}

export const EMPTY: TableV1 = make({}, []);

export function admit(value: unknown): Admission<TableV1> {
  const read = readDocument(value, 'columns', VERSION);
  return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

export const documentOf = ({ stored, carried }: TableV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, columns: stored });

/** Says the choices were moved, and changes nothing else. Already said: nothing to change. */
export const markMigrated = (current: TableV1): TableV1 => (current.migrated ? current : make({ ...current.carried, migrated: true }, current.stored));

/** The words the engine has for a document it cannot read: nothing of the table is stored here for a person to reset, so none of them is ever shown. */
const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = { newer: 'Table layout is from a newer version.', malformed: 'Table layout cannot be read.' };

const kind: Kind<TableV1> = { admit, written: documentOf, refusal: () => undefined, unreadable: UNREADABLE, tooLarge: 'Table layout is too large to save.' };

/**
 * The layout of the kit's table that the choices of the picker make: the columns it was given a choice for, in the table's own order, and the ones it hid. A column with no choice is not named, so it has the default its declaration gives and takes
 * its place by the rule of every column the person has not seen. No choice of a column it offered (nothing stored, or only what a later build wrote) is no layout.
 */
export function layoutFrom(hidden: ReadonlyMap<string, boolean>): DataTableLayout | undefined {
  const chosen = LEGACY.filter((id) => hidden.has(id));
  if (chosen.length === 0) {
    return undefined;
  }

  const hiding = chosen.filter((id) => hidden.get(id) === true);
  return { order: chosen, ...(hiding.length === 0 ? {} : { hidden: hiding }) };
}

/**
 * The choice of the columns of the table of all the connections: the host's (`useColumnLayout`), with what `table.v1` holds moved into it once. A person who chose columns before the host kept them sees them from the first frame the page has: the layout the page
 * draws is the host's, else the one their choices make, and the first draw waits for both to be read. The page writes the host's store when it can keep a choice, and then says in `table.v1` that it was moved. A document that is moved already, one that holds no
 * choice, and one that cannot be read are left alone, and so is a window whose host keeps no choices: there is nowhere to move them to, and nothing is waited for.
 */
export function useConnectionsColumns(host: ColumnLayoutsHostV1 | undefined, plugin: string, scope: string): ColumnLayoutState {
  const choice = useColumnLayout(host, scope);
  const { store, snapshot } = useStored(plugin, TABLE_KEY, host !== undefined);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  const reading = store !== undefined && snapshot.phase === 'loading';
  const plan = useMemo(
    () => (store !== undefined && snapshot.phase === 'ready' && admitted.kind === 'ready' && !admitted.document.migrated ? layoutFrom(admitted.document.hidden) : undefined),
    [store, snapshot.phase, admitted],
  );
  const { layout, onLayoutChange } = choice;
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current || store === undefined || plan === undefined || onLayoutChange === undefined) {
      return;
    }

    moved.current = true;
    // A list the host holds is the person's later choice, or another window's move: it stays, and only the mark is made.
    if (layout === undefined) {
      onLayoutChange(plan);
    }

    void changeIn(store, kind, markMigrated);
  }, [store, plan, layout, onLayoutChange]);
  return { ...choice, layout: layout ?? plan, waiting: choice.waiting || reading };
}
