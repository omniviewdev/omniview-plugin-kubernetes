import type { DataTableLayout } from '@omniviewdev/kit';
import type { ColumnLayoutSnapshotV1, ColumnLayoutsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useSyncExternalStore } from 'react';

// The columns a person chose for a table this plugin draws itself on a custom page: the host keeps them, in the store it keeps for the plugin's own list pages (`context.columns`, the host's `ui-next/page/columnLayout`), and the page
// reads its table's choice from it as a list page's is read: one snapshot for each scope, the same object until THAT scope's choice changes, so the page is drawn again for its own table's change and for nothing else. The scope of a table is the key of the type it shows
// (`typeKeyOf`), else `page:<page id>`.

/** The host has no store of choices for this window (a host that predates it, or a window that keeps none): the table draws the columns it declares, and the page offers no chooser. */
const NONE: ColumnLayoutSnapshotV1 = { layout: undefined, writable: false };

const NEVER = (): (() => void) => () => undefined;
const NOT = (): boolean => false;

/** What the Columns chooser is given while a choice cannot be kept: it says nothing to a change, and prints the reason (`disabledReason`). */
export const IGNORED = (): void => undefined;

/** Why the person cannot change the columns now, in the host's own words for it: the host has not answered yet, or what it holds cannot be read. */
export const LOADING = 'Column choices are loading';
export const UNREADABLE = 'Column choices could not be read';

export type ColumnLayoutState = {
  /** The host keeps the choices of this window's tables. Absent: the page draws no chooser and the table no handle. */
  readonly kept: boolean;
  /** What the person chose for the table, in the kit table's words; `undefined`: the columns it declares. */
  readonly layout: DataTableLayout | undefined;
  /** What the table calls when the person changes the layout (a width, a place) and the chooser is told of the same; `undefined` while a choice cannot be kept, and then the table offers no handle. */
  readonly onLayoutChange: ((next: DataTableLayout) => void) | undefined;
  /** The host's first read is out and within its time: the page holds the first draw of its table, so that the columns drawn are the person's from the first frame. */
  readonly waiting: boolean;
  /** Why a choice cannot be kept now; `undefined` when it can. */
  readonly reason: string | undefined;
};

/**
 * The person's choice for the table filed under `scope`, and what the table and the chooser are told of it. The same function and the same layout for as long as the scope's content is.
 */
export function useColumnLayout(host: ColumnLayoutsHostV1 | undefined, scope: string): ColumnLayoutState {
  const subscribe = host?.subscribe ?? NEVER;
  const { layout, writable } = useSyncExternalStore(subscribe, () => host?.snapshot(scope) ?? NONE);
  const waiting = useSyncExternalStore(subscribe, host?.waiting ?? NOT);
  const unreadable = useSyncExternalStore(subscribe, host?.unreadable ?? NOT);
  return {
    kept: host !== undefined,
    layout,
    onLayoutChange: writable ? host?.writer(scope) : undefined,
    waiting,
    reason: writable ? undefined : unreadable ? UNREADABLE : LOADING,
  };
}
