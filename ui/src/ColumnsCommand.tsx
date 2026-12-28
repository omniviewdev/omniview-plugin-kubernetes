import { ColumnChooser, type ColumnChooserColumn } from '@omniviewdev/kit';

import type { ColumnLayoutState } from './columnLayout';

/** What the chooser is given while a choice cannot be kept: it says nothing to a change, and prints the reason (`disabledReason`). */
const IGNORED = (): void => undefined;

/** The Columns command of a table this plugin draws itself: the kit's chooser over the person's choice (`useColumnLayout`), which says why it changes nothing while a choice cannot be kept. It sits at the end of the table's toolbar lane. */
export function ColumnsCommand({ columns, choice }: { readonly columns: readonly ColumnChooserColumn[]; readonly choice: ColumnLayoutState }) {
  return <ColumnChooser label="Columns" columns={columns} layout={choice.layout} onLayoutChange={choice.onLayoutChange ?? IGNORED} disabledReason={choice.reason} />;
}
