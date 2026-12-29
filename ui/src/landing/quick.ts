import type { CustomPageContextV1, InspectRecordV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, useMemo } from 'react';

import { usePublishRead } from '../extensions/reads';
import { utcStamp } from '../kinds/detail/text';

import { statedOf, versionOf, type Shown } from './facts';
import { allowedOf, primaryOf, standingOf, toneOf, type ConnectionRow } from './model';
import { environmentWord } from './organization/environments';
import type { Folder } from './organization/folders';

// The quick view of a connection (the mock's drawer, `inspectRecord` in k8s-connections.js): a record the page gives the host (`context.inspector`, LH4c), which draws it in the window's right region. It says what the landing knows of the connection, from the row's own
// derivations (`facts.ts`, `primaryOf`), and its More actions is the page's one menu for the connection (`useConnectionActions`), contributors' items included, so there is no second list of actions. The record goes to the host alone: nothing here is logged or given to a contributor.

/** The cluster's facts as the record says them: text, with the last known value marked as such; a fact that is not known says why, in the words of its row's tip; one on its way is empty, which the panel draws as its dash. */
type Facts = { readonly platform: string; readonly version: string; readonly region: string };

const said = (shown: Shown): string => (shown.kind === 'text' ? (shown.last === true ? `${shown.text} (last known)` : shown.text) : shown.kind === 'missing' ? shown.reason : '');

/** The host refuses a record whose list value holds more items than this. */
const ITEMS = 16;

const NO_FOLDERS: readonly Folder[] = [];

function recordOf(row: ConnectionRow, facts: Facts, folders: readonly Folder[], menu: string, open: (row: ConnectionRow) => void, close: () => void): InspectRecordV1 {
  const { word, role } = standingOf(row);
  const primary = primaryOf(row);
  const reason = row.reason?.trim();
  const opened = row.opened === undefined ? undefined : utcStamp(row.opened);
  const environment = environmentWord(row.environment);
  const filed = folders.filter(({ id }) => row.folders.includes(id)).map(({ id, name }) => (row.automatic.includes(id) ? `${name} (by rule)` : name));
  return {
    title: row.name,
    identity: row.identity,
    meta: row.description,
    status: { label: word, role },
    rows: [
      { label: 'Platform', value: facts.platform },
      { label: 'Kubernetes', value: facts.version },
      { label: 'Region', value: facts.region },
      ...(environment === undefined ? [] : [{ label: 'Environment', value: environment }]),
      ...(opened === undefined ? [] : [{ label: 'Last opened', value: opened }]),
      ...(row.pinned ? [{ label: 'Pinned', value: 'Yes' }] : []),
      ...(filed.length === 0 ? [] : [{ label: 'Folders', value: filed.join(', ') }]),
      ...(row.tags === undefined || row.tags.length === 0 ? [] : [{ label: 'Tags', value: row.tags.slice(0, ITEMS) }]),
      ...(row.note === undefined ? [] : [{ label: 'Note', value: row.note }]),
      { label: 'Connection ID', value: row.key, mono: true, copy: true },
    ],
    notice: reason === undefined || reason === '' ? undefined : { tone: toneOf(row.role), message: reason },
    primary: { label: primary.label, onSelect: () => { open(row); }, disabled: allowedOf(row).open, busy: primary.busy },
    menu: { id: menu, key: row.key },
    onClose: close,
  };
}

/** What the page keeps of its quick view: the key of the connection the person asked to see (`key`, which `set` changes), the page's connections and folders, the id of its menu and how it opens a connection. */
type Asked = {
  readonly key: string | undefined;
  readonly set: (key: string | undefined) => void;
  readonly rows: readonly ConnectionRow[];
  readonly folders: readonly Folder[] | undefined;
  readonly menu: string;
  readonly open: (row: ConnectionRow) => void;
};

/**
 * Mirrors the person's choice in the host's quick view, as the contract asks of a page that keeps something open: in an effect, so that it comes back when the host dropped it with the page (a tab left and come back to) and follows every change of the connection
 * (its state, name, tags, folders, pin). `onClose` is the person's close and ends the choice. A connection that is no longer listed ends it too, and it is not shown again if it returns. A place of the page that leaves its row out changes nothing: the quick view is about the connection.
 */
export function useQuickView({ inspector, plugin }: Pick<CustomPageContextV1, 'inspector' | 'plugin'>, { key, set, rows, folders = NO_FOLDERS, menu, open }: Asked): void {
  const row = key === undefined ? undefined : rows.find((candidate) => candidate.key === key);
  if (key !== undefined && row === undefined) {
    set(undefined);
  }

  // The facts are read for the connection that is shown and for no other, and said to the menu as a row says them (`reads.ts`), so that More actions asks contributors with the facts its row would. They are text before they are a dependency, so that a read that is the same again shows nothing again.
  const read = usePublishRead(plugin, row?.key);
  const platform = row === undefined ? '' : said(statedOf(row, 'platform'));
  const version = row === undefined ? '' : said(versionOf(row, read));
  const region = row === undefined ? '' : said(statedOf(row, 'region'));
  const record = useMemo(
    () => (row === undefined ? null : recordOf(row, { platform, version, region }, folders, menu, open, () => { set(undefined); })),
    [row, platform, version, region, folders, menu, open, set],
  );
  useEffect(() => {
    inspector?.show(record);
  }, [inspector, record]);
}
