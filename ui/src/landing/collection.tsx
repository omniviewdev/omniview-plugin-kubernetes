import { Avatar, MissingValue, ResourceCard, type DataTableColumn } from '@omniviewdev/kit';
import { connectionVisualKey } from '@omniviewdev/runtime/ui/v2';
import type { ReactNode } from 'react';

import { Since } from '../kinds/detail/cells';

import { lineOf, toneOf, type ConnectionRow } from './model';
import { environmentWord } from './organization/environments';
import type { Folder } from './organization/folders';
import { ConnectionIdentity, ConnectionStatus, FactValue, Many, RowActions } from './parts';

// How a collection of connections is laid out, as the rows of a table and as cards: what the home page lists (the mock's home list is its Connections table: the same columns, with no sorting and no choice of columns)
// and what the page of all of them draws in either presentation. Both read the same row and say the same things; only the shape differs.

export type CollectionInput = {
  /** The id the plugin is installed under: the facts are read for it. */
  readonly plugin: string;
  /** What `useMenu` answered for the page: the buttons of a row or a card open it. */
  readonly menu: string;
  /** What the name of a connection and its first button do: open it through the host. */
  readonly open: (row: ConnectionRow) => void;
  /** The folders, for the Folders column: a connection holds the ids of its folders, and the column says their names. */
  readonly folders?: readonly Folder[] | undefined;
};

/** The id of the connection's column: the identity column of the table, which the person cannot hide and which leads. */
export const IDENTITY_COLUMN = 'name';

/** What the count of a cell of several items takes after the first (`+12` and its gap), so that the column keeps room for it whatever it clips. */
const COUNT = 28;

/**
 * Every column of the table, in the mock's order: the connection, its state, its Kubernetes version and its region, which start shown, the columns the mock hides at first that the row knows (platform, environment, pinned, tags, folders, last opened, each of them `defaultHidden`), and its buttons. The person shows, hides and orders them in the Columns chooser, and the host keeps what they chose (`list.tsx`). The fixed ones keep their width whatever a row says, so that a row
 * that goes from `Sign in` to `Open` moves no other column: the version and the buttons have the mock's widths (`HOME_WIDTHS`, `ACTIONS_WIDTH`), and the state and the region are wider than the mock's (140 and 90): the kit's cell keeps 10 px each side, and the
 * host's longest word for a state (`Certificate problem`, 120 px beside a 16 px glyph) and the longest AWS region (`ap-southeast-2`, 95 px) need it. The mock's other optional columns (nodes, account, cluster, user, kubeconfig, API server, default namespace, connection ID) are not here:
 * the row does not know them. A list of columns keeps its identity: the page makes it once for the same plugin, menu, folders and way of opening.
 */
export function allColumns({ plugin, menu, open, folders = [] }: CollectionInput): ReadonlyArray<DataTableColumn<ConnectionRow>> {
  const named = new Map(folders.map(({ id, name }) => [id, name]));
  const foldersOf = (row: ConnectionRow): readonly string[] => row.folders.flatMap((id) => named.get(id) ?? []);
  return [
    {
      id: IDENTITY_COLUMN,
      header: 'Connection',
      fit: 'id',
      lead: 24,
      sortKey: (row) => row.name,
      text: (row) => {
        const line = lineOf(row);
        return line === undefined ? [{ text: row.name }] : [{ text: row.name }, { text: line, font: 'small' }];
      },
      cell: (row) => (
        <ConnectionIdentity
          plugin={plugin}
          row={row}
          onOpen={() => {
            open(row);
          }}
        />
      ),
    },
    { id: 'status', header: 'Status', fit: 'fixed', width: 160, sortKey: (row) => row.word, cell: (row) => <ConnectionStatus row={row} /> },
    { id: 'version', header: 'Kubernetes', fit: 'fixed', width: 130, cell: (row) => <FactValue plugin={plugin} row={row} fact="version" /> },
    { id: 'region', header: 'Region', fit: 'fixed', width: 120, cell: (row) => <FactValue plugin={plugin} row={row} fact="region" /> },
    { id: 'platform', header: 'Platform', fit: 'fixed', width: 140, defaultHidden: true, cell: (row) => <FactValue plugin={plugin} row={row} fact="platform" /> },
    { id: 'environment', header: 'Environment', fit: 'fixed', width: 150, defaultHidden: true, cell: (row) => environmentWord(row.environment) ?? <MissingValue name="No environment" /> },
    { id: 'pinned', header: 'Pinned', fit: 'fixed', width: 90, defaultHidden: true, cell: (row) => (row.pinned ? 'Pinned' : <MissingValue name="Not pinned" />) },
    { id: 'tags', header: 'Tags', fit: 'flex', trail: COUNT, defaultHidden: true, text: (row) => row.tags?.[0] ?? '', cell: (row) => (row.tags === undefined ? null : <Many items={row.tags} none="No tags" />) },
    { id: 'folders', header: 'Folders', fit: 'flex', trail: COUNT, defaultHidden: true, text: (row) => foldersOf(row)[0] ?? '', cell: (row) => <Many items={foldersOf(row)} none="No folders" /> },
    { id: 'opened', header: 'Last opened', fit: 'fixed', width: 110, defaultHidden: true, cell: (row) => (row.opened === undefined ? <MissingValue name="Never opened" /> : <Since at={row.opened} />) },
    { id: 'actions', header: 'Actions', hideHeader: true, fit: 'fixed', width: 184, align: 'end', cell: (row) => <RowActions plugin={plugin} row={row} open={open} menu={menu} /> },
  ];
}

/** The columns the mock's home list has, and the page of all the connections starts with: the ones that start shown. */
export const connectionColumns = (input: CollectionInput): ReadonlyArray<DataTableColumn<ConnectionRow>> => allColumns(input).filter((column) => column.defaultHidden !== true);

/**
 * The card of a connection (the mock's `contextCards`): its tile, its name and its state, the line under them, its platform, region and Kubernetes version, and the buttons of a row. The border says a connection that
 * needs attention (warning) from one that failed (error), by the role the host gives its state, and the word beside it says the same. A card is the same function of its row for as long as the page's plugin, menu and way
 * of opening are, so that the grid draws again only the card whose row changed.
 */
export function connectionCard({ plugin, menu, open }: CollectionInput): (row: ConnectionRow) => ReactNode {
  return (row) => (
    <ResourceCard
      title={row.name}
      lead={<Avatar name={row.name} size={20} shape="square" icon="server" color={row.color} visual={connectionVisualKey(plugin, row.key)} />}
      status={<ConnectionStatus row={row} />}
      meta={lineOf(row)}
      metrics={[
        { label: 'Platform', value: <FactValue plugin={plugin} row={row} fact="platform" /> },
        { label: 'Region', value: <FactValue plugin={plugin} row={row} fact="region" /> },
        { label: 'Kubernetes', value: <FactValue plugin={plugin} row={row} fact="version" /> },
      ]}
      tone={toneOf(row.role)}
      menu={{ id: menu, key: row.key }}
      actions={<RowActions plugin={plugin} row={row} open={open} menu={menu} />}
    />
  );
}
