import { useMenu, type EmptyStateProps, type MenuItem, type PageHeaderCommands } from '@omniviewdev/kit';
import type { ConnectionOpenOptionsV1, ConnectionOpenResultV1, ConnectionVerbResultV1, ConnectionsHostV1, CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useCallback, useState } from 'react';

import { connectionMenu } from '../extensions/connection';
import { readOf } from '../extensions/reads';

import { copyText } from './clipboard';
import { CONNECTION_PAGE, CONNECTION_PARAM } from './entry';
import { allowedOf, type ConnectionRow } from './model';
import type { Dialog } from './organization/FolderDialogs';
import { setMember, type Folder, type Folders } from './organization/folders';
import type { Identities } from './organization/identities';
import type { IdentitySheetProps } from './organization/IdentitySheet';
import { useResettable } from './organization/reset';
import { pin, unpin } from './organization/schema';
import type { Organization } from './organization/store';
import { useQuickView } from './quick';

// What both pages of the landing do the same way: read the host's again, and give each connection the actions the host offers the plugin (`context.connections`): opening it, the verbs on it, and the menu that offers them.

/** The page's Refresh: it reads the host's list again (`context.connections.refresh`, which never rejects) and says while it does. */
export function useRefresh(connections: ConnectionsHostV1): { readonly refreshing: boolean; readonly refresh: () => void } {
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    void connections.refresh().finally(() => {
      setRefreshing(false);
    });
  };
  return { refreshing, refresh };
}

/**
 * The window's Settings on this plugin's own page (`context.settings.open`, LH1), as the mock draws it twice: the page header's secondary command `Kubernetes settings` and the empty state's action `Open Kubernetes settings`, with one glyph. A host that predates `settings` gives the page
 * none (a plugin tests for it, as for every member that came after the first), and then there is nothing to open: the page draws neither control.
 */
export function settingsCommands(settings: CustomPageContextV1['settings']): Pick<PageHeaderCommands, 'secondary'> {
  return settings === undefined ? {} : { secondary: [{ id: 'settings', label: 'Kubernetes settings', icon: 'sliders-horizontal', onSelect: () => { settings.open(); } }] };
}

export function settingsAction(settings: CustomPageContextV1['settings']): EmptyStateProps['action'] {
  return settings === undefined ? undefined : { label: 'Open Kubernetes settings', icon: 'sliders-horizontal', onSelect: () => { settings.open(); } };
}

/** The verbs of `context.connections` that the menu offers: the host runs each, and asks the person first for the two that are destructive. */
type Verb = 'connect' | 'check' | 'disconnect' | 'remove';

/** What a page tells of an answer of the host: a sentence in a notice of the page, with the host's own line as its message. */
export type Answer = {
  readonly tone: 'error' | 'success';
  readonly title: string;
  readonly text: string;
  /** The connection the answer is about, when it is one a verb was run on. */
  readonly key?: string | undefined;
  /** Opens the host's Credentials page: set while the connection the answer is about is one the host refused on its credential, which is what the person has to deal with there. */
  readonly credentials?: (() => void) | undefined;
};

/** What did not happen, by the verb, as the host says it of an open that fails: `Couldn't open <name>`. A check that finds the connection unhealthy has run: it is what it found that is told. */
const FAILED: Readonly<Record<Verb | 'open', (name: string) => string>> = {
  open: (name) => `Couldn't open ${name}.`,
  connect: (name) => `Couldn't connect ${name}.`,
  check: (name) => `${name} failed its check.`,
  disconnect: (name) => `Couldn't disconnect ${name}.`,
  remove: (name) => `Couldn't remove ${name}.`,
};

/**
 * What the page says of what a verb came to. The host's line when it failed (the host made it safe to show). Nothing when the person said no to the host's question (`cancelled`: nothing ran, and there is nothing to
 * tell), nothing for a verb that worked (the connection says it: its state, or its row going), except for a check, which changes nothing the row shows and so is told.
 */
export function answerOf(verb: Verb | 'open', name: string, result: ConnectionOpenResultV1 | ConnectionVerbResultV1): Answer | undefined {
  if (result.ok) {
    return verb === 'check' ? { tone: 'success', title: 'Check passed.', text: name } : undefined;
  }

  return 'cancelled' in result && result.cancelled === true ? undefined : { tone: 'error', title: FAILED[verb](name), text: result.reason };
}

/** An answer about the connection `key`. */
const told = (answer: Answer | undefined, key: string): Answer | undefined => (answer === undefined ? undefined : { ...answer, key });

/** What a page does with its connections. */
export type ConnectionActions = {
  /** The id `useMenu` returned: the context menu of every row and card, and what the buttons of a row open. */
  readonly menu: string;
  /** Opens the connection through the host, which starts it first when it is not connected; a failure is told in the page's notice. */
  readonly open: (row: ConnectionRow, options?: ConnectionOpenOptionsV1) => void;
  /** The verbs on a connection, as the menu runs them: the host asks first for the two that are destructive, and a failure is told in the page's notice. */
  readonly run: (verb: Verb, row: ConnectionRow) => void;
  /** What the person's organization does to a connection, and what edits its name and tags: the menu's items are made of them, and so are the controls of a connection's own page (`connection.tsx`). Absent where the host keeps none. */
  readonly organize: Organize;
  readonly identify: Identify | undefined;
  /** What the page tells of the last verb that did not work (or of a check that did). Absent: nothing. */
  readonly answer: Answer | undefined;
  readonly dismiss: () => void;
  /** Tells the page's notice of a change that did not come to be (a move, a collapse), as a verb that did not work is told. */
  readonly tell: (answer: Answer) => void;
  /** The connection whose name and tags the person is editing (`organization/IdentitySheet.tsx`), with the name it had when the editor opened and, where the host can rename it, how. Absent: none. */
  readonly editing: IdentitySheetProps['target'] | undefined;
  readonly stopEditing: () => void;
  /** The header overflow's items for the person's organization (Create folder…, and Reset… for each saved document that cannot be read), the dialog that one of them (or the Folders submenu) opened, and how to close it (told why when the person has to know). */
  readonly overflow: PageHeaderCommands['menu'];
  readonly dialog: Dialog | undefined;
  readonly stopDialog: (told?: string) => void;
};

/** What the menu does with the person's organization where the host keeps one: saves a change of it (a pin, a folder) while that connection's items wait, offers its folders, and says why an item is unavailable for a connection (what is saved cannot be read, or a change of that connection is being saved). */
type Organize = { readonly save: (row: ConnectionRow, change: Promise<string | undefined>, what: string) => Promise<void>; readonly unavailable: (row: ConnectionRow, locked: string | undefined) => string | undefined; readonly pins: Organization | undefined; readonly folders: Folders | undefined; readonly create: (row: ConnectionRow) => void };

/** What the menu does with the person's name and tags where the host keeps them or can rename: says what its item is called (it takes the name too where the host can rename), opens the editor for a connection, and says why the item is unavailable for it (where the host cannot rename: what is saved cannot be read, or its own entry cannot; where it can, the name is always there to edit). */
type Identify = { readonly label: string; readonly edit: (row: ConnectionRow) => Promise<void>; readonly unavailable: (row: ConnectionRow) => string | undefined };

/** Why the item of a connection waits: a save of it is under way. */
const SAVING = 'Saving…';

/** Why the quick view's item waits: a narrow window, where the host draws no region (`inspector.hasRoom`, LH7). */
const NO_ROOM = 'Window too narrow';

/** Why a folder's box of a connection cannot be changed by hand: a rule of the folder puts the connection in it. */
const BY_RULE = 'Added by a rule';

/** What a folder's box says of the connection, as the Folders submenu's checkbox and the connection page's draw it: whether it is in, why it cannot be changed by hand, and the change (saved through `save`, which waits and tells). */
export const membership = (row: ConnectionRow, folder: Folder, save: Organize['save'], change: Folders['change']) => ({
  checked: row.folders.includes(folder.id),
  disabled: row.automatic.includes(folder.id) ? BY_RULE : undefined,
  onChange: (checked: boolean): void => { void save(row, change(setMember(folder.id, row.key, checked)), 'change the folders of'); },
});

/** What the pin of a connection is, as the menu's item and the connection page's switch have it: why it cannot be changed now, and the change (saved through `save`). Absent where the host keeps no organization. */
export const pinOf = (row: ConnectionRow, { save, unavailable, pins }: Organize) =>
  pins === undefined ? undefined : { disabled: unavailable(row, pins.locked ? pins.sentence : undefined), toggle: (): void => { void save(row, pins.change(row.pinned ? unpin(row.key) : pin(row.key)), row.pinned ? 'unpin' : 'pin'); } };

function foldersOf(row: ConnectionRow, { save, unavailable, create }: Organize, { folders, unreadable, sentence, change }: Folders): MenuItem {
  const items: readonly MenuItem[] = [
    ...folders.map((folder): MenuItem => ({ kind: 'checkbox', id: folder.id, label: folder.name, ...membership(row, folder, save, change) })),
    ...(unreadable === 0 ? [] : [{ kind: 'action', id: 'unreadable', label: `${String(unreadable)} unavailable ${unreadable === 1 ? 'folder' : 'folders'}`, disabled: 'Could not be read', onSelect: () => undefined } satisfies MenuItem]),
    { kind: 'separator', id: 'new-separator' },
    { kind: 'action', id: 'new-folder', label: 'New folder…', icon: 'folder-plus', onSelect: () => { create(row); } },
  ];
  return { kind: 'submenu', id: 'folders', label: 'Folders', icon: 'folder', disabled: unavailable(row, sentence), items };
}

/**
 * The items of the menu of one connection, by the mock's groups (`connectionMenuItems`): its quick view first (where the host has a place to draw it: `quick.ts`), what opens it (in the window, in a tab, and where the host has windows to open, in one of its own), pinning it and editing its tags (where the host keeps the
 * person's organization: the items are left out where it does not), the verbs on its connection, the page of its settings (where the host can open a page), its name, and removing it. An item the host would refuse says why.
 */
function itemsOf(row: ConnectionRow, actions: Pick<ConnectionActions, 'open' | 'run' | 'organize' | 'identify'> & { readonly credentials: (() => void) | undefined; readonly windows: boolean; readonly quick: { readonly show: () => void; readonly unavailable: string | undefined } | undefined; readonly settings: (() => void) | undefined; readonly cancel: ((key: string) => Promise<void>) | undefined }): readonly MenuItem[] {
  const allowed = allowedOf(row);
  const { organize, identify } = actions;
  const { folders } = organize;
  const pinning = pinOf(row, organize);
  const organizing: readonly MenuItem[] = [
    ...(pinning === undefined ? [] : [{ kind: 'action', id: 'pin', label: row.pinned ? 'Unpin' : 'Pin', icon: 'pin', disabled: pinning.disabled, onSelect: pinning.toggle } satisfies MenuItem]),
    ...(folders === undefined ? [] : [foldersOf(row, organize, folders)]),
    ...(identify === undefined ? [] : [{ kind: 'action', id: 'tags', label: identify.label, icon: 'pencil', disabled: identify.unavailable(row), onSelect: () => { void identify.edit(row); } } satisfies MenuItem]),
  ];
  return [
    ...(actions.quick === undefined ? [] : [{ kind: 'action', id: 'quick', label: 'Quick view', icon: 'panel-right-open', disabled: actions.quick.unavailable, onSelect: actions.quick.show } satisfies MenuItem]),
    { kind: 'action', id: 'open', label: row.state === 'connected' ? 'Open' : 'Connect and open', icon: 'boxes', disabled: allowed.open, onSelect: () => { actions.open(row); } },
    { kind: 'action', id: 'open-new', label: 'Open in new tab', icon: 'copy', disabled: allowed.open, onSelect: () => { actions.open(row, { newTab: true }); } },
    ...(actions.windows ? [{ kind: 'action', id: 'open-window', label: 'Open in new window', icon: 'external-link', disabled: allowed.open, onSelect: () => { actions.open(row, { newWindow: true }); } } satisfies MenuItem] : []),
    ...(organizing.length === 0 ? [] : [{ kind: 'separator', id: 'organize' } satisfies MenuItem, ...organizing]),
    { kind: 'separator', id: 'verbs' },
    row.state === 'connecting' && actions.cancel !== undefined
      ? { kind: 'action', id: 'cancel', label: 'Cancel', icon: 'close', onSelect: () => { void actions.cancel?.(row.key); } }
      : { kind: 'action', id: 'connect', label: 'Connect', icon: 'plug', disabled: allowed.connect, onSelect: () => { actions.run('connect', row); } },
    ...(row.credentialRefused === true && actions.credentials !== undefined ? [{ kind: 'action', id: 'credentials', label: 'Open Credentials', icon: 'key-round', onSelect: actions.credentials } satisfies MenuItem] : []),
    { kind: 'action', id: 'check', label: 'Check connection', icon: 'circle-check', disabled: allowed.check, onSelect: () => { actions.run('check', row); } },
    { kind: 'action', id: 'disconnect', label: 'Disconnect…', icon: 'unplug', disabled: allowed.disconnect, onSelect: () => { actions.run('disconnect', row); } },
    ...(actions.settings === undefined ? [] : [{ kind: 'action', id: 'settings', label: 'Connection settings', icon: 'sliders-horizontal', onSelect: actions.settings } satisfies MenuItem]),
    { kind: 'separator', id: 'name' },
    { kind: 'action', id: 'copy-name', label: 'Copy name', onSelect: () => { void copyText(row.name); } },
    { kind: 'separator', id: 'remove-separator' },
    { kind: 'action', id: 'remove', label: 'Remove connection…', icon: 'trash', destructive: true, disabled: allowed.remove, onSelect: () => { actions.run('remove', row); } },
  ];
}

/**
 * The page's actions on its connections: the one menu, defined once with the kit's `useMenu` and made the context menu of every row and card by its key (`menuTrigger`, the table's `rowMenu`, a card's `menu`), and
 * the answers of the host. The host's menu resolves the key when it opens, against the rows as they are then, so the items are the connection's own, with what the host would refuse said and not offered; a connection
 * that is gone has none. The page asks the person nothing: `disconnect` and `remove` open the host's own question and run only on a yes. Pin and Unpin change the person's organization (`organization/store.ts`), say in the page's notice the one
 * sentence of why they did not, and are unavailable for a connection while the change of that connection is being saved (as the mock's are while a save is under way). Edit name and tags… (Edit tags… where the host cannot `rename`) opens the editor of the connection's name and of the person's tags, note and avatar color
 * (`organization/IdentitySheet.tsx`, over `organization/identities.ts`) for the connection, once the host has answered the read of what is saved; where the host cannot rename it is unavailable, with the reason as its tip, while what is saved cannot be read and for a connection whose own entry cannot. Where it can, the item is always there, and the editor opens with the tags unavailable (and says why) when what is saved cannot be read, is not kept at all or has not answered: the name is the host's, and renaming needs none of it. What other plugins offer for a connection (`kubernetes/connection-actions`) follows the page's own items, behind a separator, when the host gives the page `extensions`: it is
 * asked INSIDE the menu's opening, with the key of the connection, the facts of the host's connection (`extensions/connection.ts`; none of the organization is one) and the connection's name as its card says it, which is what a
 * command chosen in the menu says it was chosen for.
 * Connection settings opens the page of the connection's settings (`connection.tsx`) with its key, where the host has `openPage`, as a link would (the tab goes there unless a tab shows it already), as the mock's item does. `run`, `organize` and `identify` are what the items are made of, returned for that page's controls, so that a pin, a folder, a name and a verb are one thing in both.
 */
export function useConnectionActions(context: Pick<CustomPageContextV1, 'connections' | 'extensions' | 'inspector' | 'openPage' | 'plugin'>, rows: readonly ConnectionRow[], organization: Organization | undefined, identities: Identities | undefined, folders: Folders | undefined): ConnectionActions {
  const { connections, extensions, openPage } = context;
  const { rename, openCredentials } = connections;
  // `newWindow` has no member of its own to test for: a host that takes it has `openPage` too, and one that predates both would open the connection in a tab and say nothing, so the item is offered only where `openPage` is.
  const windows = openPage !== undefined;
  const [dialog, setDialog] = useState<Dialog>();
  // The connection whose quick view the person asked for: the host draws it where it has `inspector` (`quick.ts`).
  const [peeked, peek] = useState<string>();
  const resettable = useResettable(context.plugin);
  const overflow: PageHeaderCommands['menu'] = [
    ...(folders === undefined ? [] : [{ id: 'folder-create', label: 'Create folder…', icon: 'folder-plus' as const, disabled: folders.sentence, onSelect: () => { setDialog({ kind: 'create' }); } }]),
    ...resettable.map((document) => ({ id: `reset-${document.name}`, label: `Reset ${document.name}…`, destructive: true, onSelect: () => { setDialog({ kind: 'reset', document }); } })),
  ];
  const [answer, setAnswer] = useState<Answer | undefined>(undefined);
  const dismiss = useCallback(() => {
    setAnswer(undefined);
  }, []);

  const open = useCallback(
    (row: ConnectionRow, options?: ConnectionOpenOptionsV1) => {
      setAnswer(undefined);
      void connections.open(row.key, options).then((result) => {
        setAnswer(told(answerOf('open', row.name, result), row.key));
      });
    },
    [connections],
  );
  const run = useCallback(
    (verb: Verb, row: ConnectionRow) => {
      setAnswer(undefined);
      void connections[verb](row.key).then((result) => {
        setAnswer(told(answerOf(verb, row.name, result), row.key));
      });
    },
    [connections],
  );
  // The connections whose change is being saved: the item of one of them is unavailable until the host has answered, so that a press on what is not yet pinned cannot ask for it twice.
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set<string>());
  const save = useCallback(
    async (row: ConnectionRow, change: Promise<string | undefined>, what: string): Promise<void> => {
      setAnswer(undefined);
      setSaving((now) => new Set(now).add(row.key));
      try {
        const sentence = await change;
        setAnswer(sentence === undefined ? undefined : { tone: 'error', title: `Couldn't ${what} ${row.name}.`, text: sentence });
      } finally {
        setSaving((now) => {
          const next = new Set(now);
          next.delete(row.key);
          return next;
        });
      }
    },
    [],
  );
  // The connection whose tags are being edited. The editor opens only on what the host holds: a key it has not answered is read first, and when that cannot be done the page says why, as it says what a verb did not do.
  const [editing, setEditing] = useState<ConnectionActions['editing']>(undefined);
  const stopEditing = useCallback(() => {
    setEditing(undefined);
  }, []);
  const edit = useCallback(
    async (row: ConnectionRow): Promise<void> => {
      setAnswer(undefined);
      const sentence = await identities?.settle();
      if (sentence === undefined || rename !== undefined) {
        // The editor starts from the name the host says of the connection, not from the one this page made of it to tell two of one name apart. What was not read of the saved data is told in it (`unread`), and does not stop the name.
        const known = connections.getSnapshot().connections.find((candidate) => candidate.key === row.key);
        const was = known?.name ?? row.name;
        setEditing({ key: row.key, name: row.name, unread: sentence, rename: rename === undefined ? undefined : { was, source: known?.sourceName, apply: (name) => rename(row.key, name) } });
      } else {
        setAnswer({ tone: 'error', title: `${row.name}: tags unchanged`, text: sentence });
      }
    },
    [connections, identities, rename],
  );

  const organize: Organize = { save, unavailable: (candidate, locked) => locked ?? (saving.has(candidate.key) ? SAVING : undefined), pins: organization, folders, create: (candidate) => { setDialog({ kind: 'create', key: candidate.key }); } };
  const identify: Identify | undefined = identities === undefined && rename === undefined ? undefined : { label: rename === undefined ? 'Edit tags…' : 'Edit name and tags…', edit, unavailable: (candidate) => (rename === undefined ? identities?.unavailable(candidate.key) : undefined) };
  const menu = useMenu((key) => {
    const row = key === undefined ? undefined : rows.find((candidate) => candidate.key === key);
    if (row === undefined) {
      return undefined;
    }

    const own = itemsOf(row, { open, run, windows, credentials: openCredentials, quick: context.inspector === undefined ? undefined : { show: () => { peek(row.key); }, unavailable: context.inspector.hasRoom?.() === false ? NO_ROOM : undefined }, settings: openPage === undefined ? undefined : () => { openPage({ page: CONNECTION_PAGE, params: { [CONNECTION_PARAM]: row.key } }); }, organize, identify, cancel: (connections as typeof connections & { readonly cancel?: (key: string) => Promise<void> }).cancel });
    const known = connections.getSnapshot().connections.find((candidate) => candidate.key === row.key);
    // What a command chosen in the menu says it was chosen for: the card's name, which the host takes at 256 characters (and says in one line of at most 80). It is for the person: the facts a contributor is given do not hold it.
    return extensions === undefined || known === undefined ? own : extensions.menu(connectionMenu(known, readOf(row.key)), row.key, own, row.name.slice(0, 256));
  });
  useQuickView(context, { key: peeked, set: peek, rows, folders: folders?.folders, menu, open });
  // The Credentials page is offered with the answer while the connection it is about is the one the host refused on its credential, as the list says NOW: the refusal reaches the list after the answer does.
  const shown = answer?.key !== undefined && openCredentials !== undefined && rows.some((candidate) => candidate.key === answer.key && candidate.credentialRefused === true) ? { ...answer, credentials: openCredentials } : answer;
  return { menu, open, run, organize, identify, answer: shown, dismiss, tell: setAnswer, editing, stopEditing, overflow, dialog, stopDialog: (told?: string) => { setDialog(undefined); setAnswer(told === undefined ? undefined : { tone: 'error', title: 'Nothing was reset.', text: told }); } };
}
