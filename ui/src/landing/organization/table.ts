import type { DataTableLayout } from '@omniviewdev/kit';
import type { ColumnLayoutsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, useMemo } from 'react';

import { useColumnLayout, type ColumnLayoutState } from '../../columnLayout';
import { isObject } from '../../kinds/object';

import { readDocument } from './schema';
import { useStored } from './store';

// What the table of all the connections kept of its columns before the host kept the columns of every table, `table.v1`: `{ version: 1, columns: [{ id, hidden? }] }`, by the rule of `schema.ts`. An entry is the person's choice for one column
// (`hidden: true` leaves it out, `false` shows it); a column with no choice has its default. The picker that wrote it could only hide and show, so the document has no order and no width.
//
// It is only READ, to be CARRIED OVER into the host's store of the columns a person chose (`context.columns`), and nothing writes it: what is in it stays as it is, for a build that reads it still. A document of a later version, or one that is not the shape of
// this version, is not interpreted.
//
// NOTHING SAYS IT WAS CARRIED OVER. The carrying is idempotent instead: the page hands the host the layout the choices make for as long as the host holds no list for the page, and asks nothing of this document once it holds one. The host shows a choice
// at once and keeps it a moment later (it writes once for each burst of choices, 300 ms after the last, and when the page is hidden), and a page is told nothing of when: the snapshot is the same object before and after, and the listeners are told alike of
// the write that landed and of any other change. A mark made as soon as the list was handed over was therefore made before the host had kept it, and an app killed in between found the mark and no list: the choices were lost to a write that never landed.
// With no mark, a start that finds no list carries them over again, and one that finds the list reads nothing of this document.
//
// What is left to guard is the Reset of the chooser. It says a layout that says nothing, which the host takes out of its document, and with no list the choices would be carried over again. So, for as long as this document holds choices to carry over, a layout
// that says nothing is written as the one that says the person has seen the connection and nothing else: the columns are as they are declared (the chooser says so, and offers no Reset), and the host keeps a list for the page.

export const TABLE_KEY = 'table.v1';
const VERSION = 1;

/** The columns this document could hold a choice for, in the table's own order: the ones the picker offered, which no build adds to. The connection and its buttons were never the person's to choose, and nothing else is read. */
const LEGACY = ['status', 'version', 'region', 'platform', 'environment', 'pinned', 'tags', 'folders', 'opened'] as const;

const isChoice = (item: unknown): item is { readonly id: string; readonly hidden: boolean } => isObject(item) && typeof item.id === 'string' && typeof item.hidden === 'boolean';

/** The choices a stored value holds, by column: whether the person hides it. The first entry of an id counts; what cannot be read (no object, no id, no choice) is left out, and so is a document that is not read at all. */
export function choicesIn(value: unknown): ReadonlyMap<string, boolean> {
  const hidden = new Map<string, boolean>();
  const read = readDocument(value, 'columns', VERSION);
  if (read.kind === 'document') {
    for (const item of read.held) {
      if (isChoice(item) && !hidden.has(item.id)) {
        hidden.set(item.id, item.hidden);
      }
    }
  }

  return hidden;
}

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

/** Whether a layout names no column: not in its order, not hidden and not sized. The host takes the list of such a layout out of its document, and the kit's Reset says one when no column has a width. */
export const saysNothing = ({ order, hidden, widths }: DataTableLayout): boolean => (order?.length ?? 0) === 0 && (hidden?.length ?? 0) === 0 && Object.keys(widths ?? {}).length === 0;

/**
 * The choice of the columns of the table of all the connections: the host's (`useColumnLayout`), with what `table.v1` holds carried over into it. A person who chose columns before the host kept them sees them from the first frame the page has: the layout
 * the page draws is the host's, else the one their choices make, and the first draw waits for both to be read. While the host holds no list for the page and can keep a choice, the page hands it the layout the choices make; once it holds one, that is the
 * person's, and `table.v1` is not read again. Where the host keeps no choices there is nowhere to carry them, and nothing is waited for.
 *
 * `identity` is the connection's column, which a layout that says nothing is written as naming (see the head of this file): only while there are choices to carry over, so a table with none keeps no list after a Reset.
 */
export function useConnectionsColumns(host: ColumnLayoutsHostV1 | undefined, plugin: string, scope: string, identity: string): ColumnLayoutState {
  const choice = useColumnLayout(host, scope);
  const { store, snapshot } = useStored(plugin, TABLE_KEY, host !== undefined);
  const reading = store !== undefined && snapshot.phase === 'loading';
  const plan = useMemo(() => (store !== undefined && snapshot.phase === 'ready' ? layoutFrom(choicesIn(snapshot.value)) : undefined), [store, snapshot.phase, snapshot.value]);
  const { layout, onLayoutChange } = choice;
  useEffect(() => {
    if (plan !== undefined && layout === undefined) {
      onLayoutChange?.(plan);
    }
  }, [plan, layout, onLayoutChange]);
  const change = useMemo(
    () => (plan === undefined || onLayoutChange === undefined ? onLayoutChange : (next: DataTableLayout) => {
      onLayoutChange(saysNothing(next) ? { order: [identity] } : next);
    }),
    [plan, onLayoutChange, identity],
  );
  return { ...choice, layout: layout ?? plan, onLayoutChange: change, waiting: choice.waiting || reading };
}
