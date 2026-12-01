import { DataTable, Icon, Link, ListRows, SectionCard, Stack, Text, type DataTableColumn, type LinkTarget } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { CONNECTIONS_PAGE, VIEWS_LIMIT } from './entry';
import type { ConnectionRow } from './model';
import type { View } from './organization/views';
import { ItemMenu } from './parts';
import { viewParams } from './place';

// The cards of the home page below its header (the mock's `homeCards`): one of connections, one for each folder and, when there are views, one of them. A card has a heading and a count of everything it holds; what it lists is the first of it.

const rowKey = (row: ConnectionRow): string => row.key;

/** The height at which a table starts to scroll: the header and the eight rows of two lines the home page lists, with room to spare, so that it never scrolls at the size the page lists. */
const TABLE_MAX_HEIGHT = 420;

type ConnectionsProps = {
  readonly title: string;
  /** Every connection the card holds, in the order it lists them. */
  readonly rows: readonly ConnectionRow[];
  /** How many of them it lists. */
  readonly limit: number;
  /** Where the way to all of them goes: shown only when the card lists fewer than it holds. */
  readonly to: LinkTarget;
  readonly columns: ReadonlyArray<DataTableColumn<ConnectionRow>>;
  readonly menu: string;
  /** Whether the card is collapsed, and how that changes (the person's saved data keeps it). Absent: it starts open and keeps its state in the page. */
  readonly collapse?: { readonly collapsed: boolean; readonly onChange: (collapsed: boolean) => void } | undefined;
  /** Commands at the end of its heading: a folder's `…`. */
  readonly actions?: ReactNode;
};

/** A card of connections: their rows in the compact table, and the way to all of them. A card that holds none says why (the mock's compact empty state), in a line, as the kit has no such part. */
export function ConnectionsSection({ title, rows, limit, to, columns, menu, collapse, actions }: ConnectionsProps) {
  return (
    <SectionCard title={title} meta={String(rows.length)} collapse={collapse === undefined ? { defaultOpen: true } : { open: !collapse.collapsed, onOpenChange: (open) => { collapse.onChange(!open); } }} actions={actions} pad={rows.length === 0}>
      {rows.length === 0 ? (
        <Stack direction="row" gap={8} align="baseline">
          <Text>No connections in {title}</Text>
          <Text variant="caption" tone="muted">
            Add members or an automatic rule.
          </Text>
        </Stack>
      ) : (
        <>
          <DataTable<ConnectionRow> label={title} rows={rows.slice(0, limit)} getRowKey={rowKey} columns={columns} lines={2} rowMenu={menu} maxHeight={TABLE_MAX_HEIGHT} />
          {rows.length > limit ? (
            <Stack pad={8}>
              <Link to={to}>
                <Icon name="arrow-right" /> View all {String(rows.length)}
              </Link>
            </Stack>
          ) : null}
        </>
      )}
    </SectionCard>
  );
}

/** The card of the saved views: the first of them, each a link that opens the page of all the connections as the view says, with the `…` of its menu. */
export function ViewsSection({ views, menu }: { readonly views: readonly View[]; readonly menu: string }) {
  return (
    <SectionCard title="Saved views" meta={String(views.length)}>
      <ListRows label="Saved views" rows={views.slice(0, VIEWS_LIMIT).map((view) => ({ id: view.id, title: view.name, icon: <Icon name="bookmark" />, to: { page: CONNECTIONS_PAGE, params: viewParams(view) }, aside: <ItemMenu menu={menu} kind="view" item={view} /> }))} />
    </SectionCard>
  );
}
