import type { ConnectionsViewV1, ConnectionV1, CustomPageContextV1, InspectRecordV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { inspect } from 'node:util';

import { InspectorPanel, LinkProvider, MenuHost, type LinkHandler } from '@omniviewdev/kit';
import { connectionActions } from '@omniviewdev/kubernetes-extension-points';
import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Profiler, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeColumns } from '../columnLayout.testing';

import { Home } from './home';
import { ConnectionsList } from './list';
import { change as changeFolders, deleteFolder, editFolder, moveFolder, REFUSED as REFUSED_FOLDER, UNREADABLE as FOLDERS_UNREADABLE, type Operation as FolderOperation } from './organization/folders';
import { REFUSED as REFUSED_IDENTITY, UNREADABLE as IDENTITIES_UNREADABLE } from './organization/identities';
import { UNREADABLE as RECORD_UNREADABLE } from './organization/migration';
import { recordOpen } from './organization/recent';
import { LIMITS, REFUSED, UNREADABLE } from './organization/schema';
import { CHANGED, SENTENCES } from './organization/store';
import { diskOf, settle, type Disk } from './organization/testing';
import { REFUSED as REFUSED_VIEW, UNREADABLE as VIEWS_UNREADABLE } from './organization/views';
import { FactValue } from './parts';
import { paramsOf, placeOf } from './place';
import { connectionOf, hostOf, viewOf } from './testing';

// The landing's two pages as the host mounts them: a component given its context, whose `connections` is the window's list of the plugin's connections, with the labels the plugin's backend put on each and what the host is
// doing to it. The host is a stand-in that holds a view and records what the page asks of it; the runtime's read of the facts a connection publishes is a fake of one world, which also records what was read for whom.

const world = vi.hoisted(() => ({
  /** What the backend publishes about a connection, by its id: current while it is connected, the last known value (stale) after. */
  facts: {} as Record<string, Record<string, { state: 'current' | 'stale'; value: string; observedAt: string }>>,
  /** The connections that are not connected: the host answers their facts with a snapshot that is not active (what it holds is the last known). */
  idle: new Set<string>(),
  /** The facts that were asked for, by which plugin, and whether they were allowed to be read. */
  asked: [] as Array<{ connection: string | undefined; plugin: string | undefined; enabled: boolean | undefined }>,
  /** The store of the plugin's saved data that the runtime gives a page for `organization.v1` (`pluginData`). None is a host that predates it, which is what the pages are given unless a test says the host holds the data. */
  data: undefined as runtime.PluginData | undefined,
  /** The store the runtime gives a page for `recent.v1`: none unless a test says the host holds the times a connection was opened at. */
  recent: undefined as runtime.PluginData | undefined,
  /** The store the runtime gives a page for `identities.v1`: none unless a test says the host holds the tags, notes and colors of the connections. */
  identities: undefined as runtime.PluginData | undefined,
  /** The store the runtime gives a page for `folders.v1`: none unless a test says the host holds the person's folders. */
  folders: undefined as runtime.PluginData | undefined,
  /** The store the runtime gives a page for `views.v1`: none unless a test says the host holds the person's saved views. */
  views: undefined as runtime.PluginData | undefined,
  /** The store the runtime gives a page for `table.v1`: none unless a test says the host holds the person's choice of columns. */
  table: undefined as runtime.PluginData | undefined,
  /** The store the runtime gives a page for `migration.v1`, the record of the import, and for the previous version's `cluster_favorites`, `cluster_overrides`, `cluster_recent`, `cluster_groups` and `hub_sections`: none unless a test says the host holds them. */
  migration: undefined as runtime.PluginData | undefined,
  legacy: undefined as runtime.PluginData | undefined,
  overrides: undefined as runtime.PluginData | undefined,
  opened: undefined as runtime.PluginData | undefined,
  groups: undefined as runtime.PluginData | undefined,
  sections: undefined as runtime.PluginData | undefined,
  /** The plugin's own connections as `useConnections` lists them: what the import looks a context name up in. */
  listed: [] as Array<{ id: string; name: string; data: { context: string } }>,
}));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    get pluginData() {
      return world.data === undefined && world.recent === undefined && world.identities === undefined && world.folders === undefined && world.views === undefined && world.table === undefined && world.migration === undefined && world.legacy === undefined && world.overrides === undefined && world.opened === undefined && world.groups === undefined && world.sections === undefined
        ? undefined
        : ({ key }: { key: string }) => (key === 'recent.v1' ? world.recent : key === 'identities.v1' ? world.identities : key === 'folders.v1' ? world.folders : key === 'views.v1' ? world.views : key === 'table.v1' ? world.table : key === 'migration.v1' ? world.migration : key === 'cluster_favorites' ? world.legacy : key === 'cluster_overrides' ? world.overrides : key === 'cluster_recent' ? world.opened : key === 'cluster_groups' ? world.groups : key === 'hub_sections' ? world.sections : world.data);
    },
    useConnections: () => ({ connections: { data: world.listed, isPending: false } }),
    useConnectionMetadata: ({ connectionID, enabled, pluginID }: { connectionID: string | undefined; enabled?: boolean; pluginID?: string }) => {
      world.asked.push({ connection: connectionID, plugin: pluginID, enabled });
      // A connection that is known and has said nothing answers an empty snapshot, as the host does: its facts are absent, not on their way.
      const entries = enabled !== false && connectionID !== undefined ? (world.facts[connectionID] ?? {}) : undefined;
      return {
        supported: true,
        transportAvailable: true,
        isLoading: false,
        error: undefined,
        snapshot: entries === undefined ? undefined : { connectionID, generation: 'g1', revision: '1', active: connectionID === undefined || !world.idle.has(connectionID), refreshing: false, entries },
        refresh: () => Promise.resolve(),
      };
    },
  };
});

// A cell of the facts columns (Kubernetes, Region, Platform) is drawn by `FactValue`: counting its calls for a fact counts the cells of that column that were drawn.
vi.mock('./parts', async (importActual) => {
  const actual = await importActual<typeof import('./parts')>();
  return { ...actual, FactValue: vi.fn(actual.FactValue) };
});

// jsdom lays nothing out: a table's scroll region is given the size a window would give it, so that the rows the table draws are the rows in view.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get: function get(this: HTMLElement) {
    return this.getAttribute('role') === 'region' ? 600 : 0;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get: function get(this: HTMLElement) {
    return this.getAttribute('role') === 'region' ? 1117 : 0;
  },
});

/** A connection as the host tells it, with the labels it was discovered with. */
const connection = (key: string, state: Parameters<typeof connectionOf>[1], over: Partial<ConnectionV1> = {}, labels: Record<string, string> = {}): ConnectionV1 => connectionOf(key, state, { labels, ...over });

const ready = viewOf;

/** The kit's `Link` asks its provider for an address: a page of the plugin is `#/kubernetes/<page>`, with its parameters as a query. */
const links: LinkHandler = { hrefOf: (target) => `#/kubernetes/${target.page}${target.params === undefined ? '' : `?${new URLSearchParams(target.params).toString()}`}`, onOpen: vi.fn() };

type Params = Readonly<Record<string, string>>;

// The window's side of the quick view (`context.inspector`): the record the page last gave it, drawn on the kit's own panel as the host's region does. Close drops it and then tells the page; More actions opens the page's menu by the id and the key the record names.
const held = { record: null as InspectRecordV1 | null, tell: new Set<() => void>() };
const put = (record: InspectRecordV1 | null) => {
  held.record = record;
  held.tell.forEach((tell) => { tell(); });
};

function Region() {
  const record = useSyncExternalStore((tell) => { held.tell.add(tell); return () => { held.tell.delete(tell); }; }, () => held.record);
  return record === null ? null : <InspectorPanel title={record.title} menu={record.menu} onClose={() => { put(null); record.onClose?.(); }} />;
}

/** How many times the page was drawn since the count was last cleared (the commits of its own tree), and the headers of its table as each commit left them. */
const commits = { count: 0, headers: [] as string[][] };

/**
 * A page as the window mounts it. `setParams` is the window's call to change the page's own parameters: a stand-in that records what was asked and how the tab's history is to take it, and, as the window does, gives the SAME page the new route at once. `moveTo` is what the window does when the
 * tab moves by another way (an entry of the sidebar, Back or a link). `members` are what a host that has them gives a page besides: `extensions`
 * (other plugins' items in its menus), `openPage` (a host that has it takes a window of its own for a connection), `settings` (the window's Settings on the plugin's page) and `columns` (the host's store of the columns a person chose); a host that predates one gives none of it. `renames` gives the handle `rename`, as a host that has it does.
 */
function mount(Body: typeof Home | typeof ConnectionsList, view: ConnectionsViewV1, params: Params = {}, members: Pick<CustomPageContextV1, 'columns' | 'extensions' | 'inspector' | 'openPage' | 'settings'> = {}, renames = false) {
  const host = hostOf(view, renames);
  const setParams = vi.fn<CustomPageContextV1['setParams']>((next) => {
    moveTo(next);
  });
  const drawn = (route: Params) => {
    const context: CustomPageContextV1 = { plugin: 'kubernetes', route: { page: 'landing', connection: undefined, params: route }, connections: host.connections, setParams, ...members };
    return (
      <LinkProvider handler={links}>
        <MenuHost>
          <Profiler id="page" onRender={() => { commits.count += 1; commits.headers.push([...document.querySelectorAll('th')].map((head) => head.textContent ?? '')); }}>
            <Body context={context} />
          </Profiler>
          <Region />
        </MenuHost>
      </LinkProvider>
    );
  };
  const { rerender } = render(drawn(params));
  const moveTo = (route: Params) => {
    rerender(drawn(route));
  };
  return { ...host, setParams, moveTo };
}

/** The rows of the table on screen, less its header. */
const rowsOf = () => within(screen.getByRole('region', { name: 'Connections' })).getAllByRole('row').slice(1);

/** The footer's count, where the data view says how many of how many connections are shown. */
const footer = () => document.querySelector('[data-ov-part="footer"]');

/** The names of the connections in the rows of the table on screen, in order. */
const names = () => rowsOf().map((row) => within(row).getAllByRole('button')[0]?.textContent);

/** A connection's menu, opened by the button of its row or card, and the items in it. */
const openMenu = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: `More actions for ${name}` }), { detail: 1 });
  return within(screen.getByRole('menu')).getAllByRole('menuitem');
};

/** What the open menu is made of, its items by their labels and its separators as `|`. */
const shapeOfMenu = () => [...screen.getByRole('menu').querySelectorAll('[role="menuitem"], [role="separator"]')].map((entry) => (entry.getAttribute('role') === 'separator' ? '|' : entry.textContent));

/** The item of a connection's menu, with the menu open. */
const item = (name: string, label: string) => openMenu(name).find((entry) => entry.textContent === label) as HTMLElement;

/** Chooses an item of a connection's menu, and lets the host answer. */
const choose = async (name: string, label: string) => {
  fireEvent.click(item(name, label));
  await settle();
};

/** The page drawn as cards: how the connections are drawn is the page's own choice, made on the page. */
function mountCards(view: ConnectionsViewV1, params: Params = {}) {
  const mounted = mount(ConnectionsList, view, params);
  fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
  return mounted;
}

beforeEach(() => {
  commits.count = 0;
  commits.headers = [];
  vi.mocked(FactValue).mockClear();
  world.facts = {};
  held.record = null;
  world.idle = new Set<string>();
  world.asked = [];
  world.data = undefined;
  world.recent = undefined;
  world.identities = undefined;
  world.folders = undefined;
  world.views = undefined;
  world.table = undefined;
  world.migration = undefined;
  world.legacy = world.overrides = world.opened = world.groups = world.sections = undefined;
  world.listed = [];
});

afterEach(cleanup);

describe('the home page', () => {
  it('names the plugin, says how the connections stand, lists the first eight with what the plugin says of each and the action each is offered, and links to all of them; pressing an action opens that connection by its key', () => {
    const made = [
      connection('kind-a', 'connected'),
      connection('orders', 'disconnected', { name: 'orders-prod', description: 'EKS · us-east-1 · 111122223333' }, { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }),
      connection('sign', 'unauthorized', { reason: 'The connection needs you to sign in.' }),
      connection('down', 'unreachable', { reason: 'The server did not answer.' }),
      ...['c5', 'c6', 'c7', 'c8', 'c9', 'c10'].map((key) => connection(key, 'disconnected')),
    ];
    world.facts['kind-a'] = {
      'kubernetes.server.version': { state: 'current', value: 'v1.35.0', observedAt: '2026-11-25T11:56:00Z' },
      'kubernetes.distribution': { state: 'current', value: 'kind', observedAt: '2026-11-25T11:56:00Z' },
    };
    const { open, refresh } = mount(Home, ready(...made));

    expect(screen.getByRole('heading', { level: 1, name: 'Kubernetes' })).toBeInTheDocument();
    for (const fact of ['10 connections', '1 connected', '1 needs sign-in', '8 not connected']) {
      expect(screen.getByText(fact)).toBeInTheDocument();
    }
    expect(screen.getByRole('heading', { level: 2, name: 'Connections' })).toBeInTheDocument();

    // The first eight, in the host's order, each said by its name (never by its key) with the host's word for its state.
    const rows = rowsOf();
    expect(rows).toHaveLength(8);
    expect(rows.map((row) => within(row).getAllByRole('button')[0]?.textContent)).toEqual(['kind-a', 'orders-prod', 'sign', 'down', 'c5', 'c6', 'c7', 'c8']);
    const [kind, orders, sign, down] = rows;
    expect(within(kind).getByText('Connected')).toBeInTheDocument();
    expect(within(orders).getByText('EKS · us-east-1 · 111122223333')).toBeInTheDocument();
    expect(within(sign).getByText('Needs sign-in')).toBeInTheDocument();
    // Why a start failed is the line under the name, in place of what the plugin says of the connection.
    expect(within(sign).getByText('The connection needs you to sign in.')).toBeInTheDocument();
    expect(within(down).getByText('The server did not answer.')).toBeInTheDocument();

    // The version is the cluster's, for a connection that is connected; the region is what the labels say; what is not known is the kit's dash, with what it is and why. The facts of every connection are read,
    // connected or not: the host keeps what a connection that is not connected said last.
    expect(within(kind).getByText('v1.35.0')).toBeInTheDocument();
    expect(within(orders).getByText('us-east-1')).toBeInTheDocument();
    expect(within(orders).getByRole('img', { name: 'Kubernetes version: Not connected' })).toBeInTheDocument();
    expect(within(kind).getByRole('img', { name: 'Region: Not stated' })).toBeInTheDocument();
    // A call with no connection (the quick view's, while none is shown) reads nothing.
    expect([...new Set(world.asked.flatMap((read) => read.connection ?? []))].sort()).toEqual(['c5', 'c6', 'c7', 'c8', 'down', 'kind-a', 'orders', 'sign']);
    expect(world.asked.filter((read) => read.enabled === false)).toEqual([]);

    // The way to all of them is the kit's link to the other page, with how many there are.
    expect(screen.getByRole('link', { name: 'View all 10' })).toHaveAttribute('href', '#/kubernetes/connections');

    // Each connection is offered the action its state calls for; the host is asked to open the one pressed, by its key, and the name opens it too.
    expect(rows.slice(0, 4).map((row) => within(row).getAllByRole('button').map((button) => button.textContent))).toEqual([
      ['kind-a', 'Open', ''],
      ['orders-prod', 'Open', ''],
      ['sign', 'Sign in', ''],
      ['down', 'Retry', ''],
    ]);
    fireEvent.click(within(sign).getByRole('button', { name: 'Sign in' }));
    fireEvent.click(within(down).getByRole('button', { name: 'Retry' }));
    fireEvent.click(within(orders).getByRole('button', { name: 'orders-prod' }));
    expect(open.mock.calls).toEqual([['sign', undefined], ['down', undefined], ['orders', undefined]]);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh connections' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('puts the words of a connections list that is still being read in the kit\'s pending part, so a quick read never flashes them', () => {
    mount(Home, { loaded: false, failed: false, connections: [] });

    expect(screen.getByText('Reading connections…').closest('[data-ov-part="pending"]')).not.toBeNull();
  });
});

describe('the way to the plugin\'s settings', () => {
  const view = ready(connection('north', 'connected'));

  it('is a command of the header of both pages and the action of the empty state (the mock\'s `Kubernetes settings` and `Open Kubernetes settings`), each of which asks the window for Settings on the plugin\'s own page', () => {
    const settings = { open: vi.fn<() => void>() };
    mount(Home, view, {}, { settings });
    fireEvent.click(screen.getByRole('button', { name: 'Kubernetes settings' }));
    expect(settings.open).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Refresh connections' })).toBeInTheDocument();

    cleanup();
    mount(ConnectionsList, view, {}, { settings });
    fireEvent.click(screen.getByRole('button', { name: 'Kubernetes settings' }));
    expect(settings.open).toHaveBeenCalledTimes(2);

    // With no connection the home page says so, and its empty state has its own way to the same place.
    cleanup();
    mount(Home, ready(), {}, { settings });
    expect(screen.getByText('No connections found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Kubernetes settings' }));
    expect(settings.open).toHaveBeenCalledTimes(3);

    // The page of all the connections has it too, as the action of its own empty state.
    cleanup();
    mount(ConnectionsList, ready(), {}, { settings });
    expect(screen.getByText('No Connections')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Kubernetes settings' }));
    expect(settings.open).toHaveBeenCalledTimes(4);
  });

  it('is drawn by none of the three where the host gives the page no settings (a host that predates it), and the pages say all they said before', () => {
    for (const Body of [Home, ConnectionsList]) {
      mount(Body, view);
      expect(screen.queryByRole('button', { name: /settings/i })).toBeNull();
      expect(screen.getByRole('button', { name: 'Refresh connections' })).toBeInTheDocument();
      cleanup();
    }

    mount(Home, ready());
    expect(screen.getByText('No connections found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /settings/i })).toBeNull();

    cleanup();
    mount(ConnectionsList, ready());
    expect(screen.getByText('No Connections')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /settings/i })).toBeNull();
  });
});

describe('the menu of a connection', () => {
  /** The items of a connection's menu, by name: whether each is offered and, when it is not, the reason it says. */
  const menuOf = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${name}` }), { detail: 1 });
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    return { items, byName: (label: string) => items.find((item) => item.textContent === label) as HTMLElement };
  };
  const pick = async (name: string, label: string) => {
    fireEvent.click(menuOf(name).byName(label));
    await act(async () => {
      await Promise.resolve();
    });
  };

  it('has the mock\'s groups, says why an item the host would refuse is not offered, runs the verbs through the host (which asks the person itself), tells the host\'s line for one that failed and nothing for one the person cancelled, and draws what the host is doing', async () => {
    const reason = 'The certificate of the server could not be verified.';
    const { open, connect, check, disconnect, remove } = mount(
      Home,
      ready(
        connection('north', 'connected'),
        connection('south', 'disconnected'),
        connection('busy', 'connected', { busy: 'checking' }),
        connection('cert', 'certificate', { reason }),
      ),
    );

    // The groups and the enablement: Open, Open in new tab | Connect (not connected), Check connection and Disconnect… (connected) | Copy name | Remove connection…. The name of Open says what it does to one that is not connected.
    const north = menuOf('north');
    expect(north.items.map((item) => [item.textContent, item.getAttribute('aria-disabled')])).toEqual([
      ['Open', null],
      ['Open in new tab', null],
      ['Connect', 'true'],
      ['Check connection', null],
      ['Disconnect…', null],
      ['Copy name', null],
      ['Remove connection…', null],
    ]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(menuOf('south').items.map((item) => [item.textContent, item.getAttribute('aria-disabled')]).filter(([, disabled]) => disabled !== null)).toEqual([['Check connection', 'true'], ['Disconnect…', 'true']]);
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Connect and open' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // A check that passes is told, since nothing else on the row says it; the host is asked for the connection by its key.
    await pick('north', 'Check connection');
    expect(check).toHaveBeenCalledWith('north');
    expect(screen.getByRole('status')).toHaveTextContent('Check passed. north');

    // A verb the host answers with a line is told in the host's words; a person who said no to the host's question is told nothing, and what was told before goes.
    disconnect.mockResolvedValueOnce({ ok: false, reason: 'The connection did not stop.' });
    await pick('north', 'Disconnect…');
    expect(disconnect).toHaveBeenCalledWith('north');
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't disconnect north. The connection did not stop.");
    remove.mockResolvedValueOnce({ ok: false, reason: 'Cancelled.', cancelled: true });
    await pick('north', 'Remove connection…');
    expect(remove).toHaveBeenCalledWith('north');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    await pick('south', 'Connect and open');
    await pick('south', 'Connect');
    expect(open).toHaveBeenCalledWith('south', undefined);
    expect(connect).toHaveBeenCalledWith('south');

    // A start that failed is told by the host's reason, with the dismissal that puts it away.
    open.mockResolvedValueOnce({ ok: false, reason });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(open).toHaveBeenLastCalledWith('cert', undefined);
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't open cert. ${reason}`);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();

    // What the host is doing is drawn over the state's word, the first button is busy and does nothing and says the same word as its reason, and the menu offers nothing that the host would refuse in a sentence of its own.
    const rows = rowsOf();
    expect(within(rows[2]).getAllByText('Checking…')).toHaveLength(2);
    const primary = within(rows[2]).getByRole('button', { name: 'Open' });
    expect(primary).toHaveAttribute('aria-busy', 'true');
    expect(primary).toHaveAttribute('aria-disabled', 'true');
    expect(primary).toHaveAccessibleDescription('Checking…');
    open.mockClear();
    fireEvent.click(primary);
    expect(open).not.toHaveBeenCalled();
    expect(menuOf('busy').items.filter((item) => item.getAttribute('aria-disabled') === 'true').map((item) => item.textContent)).toEqual(['Open', 'Open in new tab', 'Connect', 'Check connection', 'Disconnect…', 'Remove connection…']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // A certificate that is not trusted says so in the host's word, and its first button is a retry that the person presses: nothing asks again by itself.
    expect(within(rows[3]).getByText('Certificate problem')).toBeInTheDocument();
    expect(within(rows[3]).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
  });

  it('offers Open in new window after Open in new tab, among what opens the connection, where the host gives the page `openPage` (a host that takes `newWindow` has it): it asks the host for a window of its own, tells the host\'s line when there is none (a browser), is refused what Open is refused, and leaves what other plugins add last; a host without `openPage` offers none', async () => {
    const sentence = 'A new window opens in the desktop app.';
    const view = ready(connection('north', 'connected'), connection('busy', 'connected', { busy: 'checking' }));
    const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => [...own, { kind: 'separator', id: 'contributed' }, { kind: 'action', id: 'tell', label: 'Tell the facts', onSelect: vi.fn() }]);
    const { open } = mount(Home, view, {}, { openPage: vi.fn(), extensions: { menu } });

    const north = menuOf('north');
    // The group of what opens the connection ends with it, and what other plugins add is last, behind a separator.
    const shape = [...screen.getByRole('menu').querySelectorAll('[role="menuitem"], [role="separator"]')].map((entry) => (entry.getAttribute('role') === 'separator' ? '|' : entry.textContent));
    expect(shape).toEqual(['Open', 'Open in new tab', 'Open in new window', '|', 'Connect', 'Check connection', 'Disconnect…', 'Connection settings', '|', 'Copy name', '|', 'Remove connection…', '|', 'Tell the facts']);
    open.mockResolvedValueOnce({ ok: false, reason: sentence });
    fireEvent.click(north.byName('Open in new window'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('north', { newWindow: true });
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't open north. ${sentence}`);

    // What the host would refuse to open is refused here as Open is: the item is there and unavailable.
    expect(menuOf('busy').byName('Open in new window')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // A host that gives the page its other members and not `openPage` offers no window, and what other plugins add stays where it was.
    cleanup();
    mount(Home, view, {}, { settings: { open: vi.fn() }, extensions: { menu } });
    expect(menuOf('north').items.map((item) => item.textContent)).toEqual(['Open', 'Open in new tab', 'Connect', 'Check connection', 'Disconnect…', 'Copy name', 'Remove connection…', 'Tell the facts']);
  });

  it('opens the connection\'s settings with its key, as a link would and not in a new tab, from Connection settings on the home page and on the page of all the connections alike, where the host gives the page `openPage`; the item is there for a connection the host is busy with', () => {
    const openPage = vi.fn();
    for (const Body of [Home, ConnectionsList]) {
      mount(Body, ready(connection('north-key', 'connected', { name: 'north' }), connection('busy', 'connected', { busy: 'checking' })), {}, { openPage });
      expect(menuOf('busy').byName('Connection settings')).not.toHaveAttribute('aria-disabled');
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      fireEvent.click(menuOf('north').byName('Connection settings'));
      cleanup();
    }
    expect(openPage.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ page: 'connection-settings', params: { id: 'north-key' } }]));
  });
});

describe('what other plugins add to the menu of a connection', () => {
  const OBSERVED = '2026-11-25T11:56:00Z';
  const said = (value: string) => ({ state: 'current' as const, value, observedAt: OBSERVED });

  /** The host's `extensions.menu` as a stand-in: the page's own items, then, after a separator, one item of a contributor. It records how it was asked. */
  const contributing = () =>
    vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => [
      ...own,
      { kind: 'separator', id: 'contributed' },
      { kind: 'action', id: 'tell', label: 'Tell the facts', onSelect: vi.fn() },
    ]);
  const openMenu = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${name}` }), { detail: 1 });
    const labels = within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    return labels;
  };

  it('asks the host INSIDE the menu\'s opening, and not before, for the point of the connection menu, with the key of the connection, the page\'s own items, the name its card says (for the person) and the facts of THAT connection: what its row last read of the cluster, and for one that was never connected what its labels state; the contributor\'s item follows the page\'s', () => {
    const connections = [
      connection('north', 'connected', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1', 'kubernetes.server': 'https://10.1.2.3:6443', 'kubeconfig.user': 'planted-user' }),
      connection('south', 'disconnected', { name: 'ops@example.com' }, { 'kubeconfig.path': '/home/me/.kube/south', 'cloud.provider': 'aws', 'cloud.region': '123456789012' }),
      connection('a', 'disconnected', { name: 'prod' }, { 'kubeconfig.path': '/home/me/.kube/config' }),
      connection('b', 'disconnected', { name: 'prod' }, { 'kubeconfig.path': '/work/config' }),
      connection('long', 'disconnected', { name: 'x'.repeat(300) }),
    ];
    world.facts.north = { 'kubernetes.server.version': said('v1.35.0-eks-planted'), 'kubernetes.capabilities': said('argo,metrics') };
    world.idle.add('south').add('a').add('b').add('long');
    const menu = contributing();
    mount(Home, ready(...connections), {}, { extensions: { menu } });
    const lastAsk = () => {
      const [outlet, key, own, about] = menu.mock.lastCall ?? [];
      return { outlet, key, about, own: own?.map((item) => item.id) };
    };

    // Nothing is asked of the host until a menu opens: a page that renders, with rows that read their facts, makes no menu.
    expect(menu).not.toHaveBeenCalled();

    // A connection that is connected: the facts of its cluster (the version without its build), and the page's items in the order they always had, then the contributor's.
    const north = openMenu('north');
    expect(north).toEqual(['Open', 'Open in new tab', 'Connect', 'Check connection', 'Disconnect…', 'Copy name', 'Remove connection…', 'Tell the facts']);
    expect(menu).toHaveBeenCalledTimes(1);
    expect(lastAsk()).toEqual({
      outlet: { point: 'connection-actions', context: { state: 'connected', provider: 'aws', region: 'us-east-1', kubernetesVersion: 'v1.35.0', clusterCapabilities: ['argo', 'metrics'] } },
      key: 'north',
      about: 'north',
      own: ['open', 'open-new', 'verbs', 'connect', 'check', 'disconnect', 'name', 'copy-name', 'remove-separator', 'remove'],
    });

    // One that was never connected: its state and the provider its labels state; its region label is a number, which is none. Its name (an email) is what its card says, so it is what a command chosen here says it was chosen for, and no fact.
    expect(openMenu('ops@example.com').at(-1)).toBe('Tell the facts');
    expect(lastAsk()).toEqual({ outlet: { point: 'connection-actions', context: { state: 'disconnected', provider: 'aws' } }, key: 'south', about: 'ops@example.com', own: expect.any(Array) as unknown });
    expect(JSON.stringify(lastAsk().outlet)).not.toMatch(/example\.com|home\/me|\.kube|10\.1\.2\.3|planted-user|123456789012/);

    // Two connections of one name: the card tells them apart and the question names the card; no fact is the name.
    openMenu('prod · .kube/config');
    expect(lastAsk()).toMatchObject({ outlet: { context: { state: 'disconnected' } }, key: 'a', about: 'prod · .kube/config' });
    openMenu('prod · work/config');
    expect(lastAsk()).toMatchObject({ key: 'b', about: 'prod · work/config' });
    expect(JSON.stringify(menu.mock.calls.map(([outlet]) => outlet))).not.toContain('prod');

    // A name that the host would not take whole is cut where it stops reading it.
    openMenu('x'.repeat(300));
    expect(lastAsk().about).toBe('x'.repeat(256));

    // Every read of a connection's facts, by the cells and by the rows that say them to the menu, is asked of the runtime for the plugin the page is of.
    expect(new Set(world.asked.map((read) => read.plugin))).toEqual(new Set(['kubernetes']));
  });
});

describe('the facts of a connection', () => {
  const OBSERVED = '2026-11-25T11:56:00Z';
  const fact = (state: 'current' | 'stale', value: string) => ({ state, value, observedAt: OBSERVED });

  /** The page of all the connections sorts them by name: a row or a card is found by the name it says. */
  const rowNamed = (name: string): HTMLElement => {
    const found = rowsOf().find((row) => within(row).getAllByRole('button')[0]?.textContent === name);
    if (found === undefined) {
      throw new Error(`no row says ${name}`);
    }

    return found;
  };
  const cardNamed = (name: string): HTMLElement => {
    // The cards are in one list, or in a list for each platform when they are grouped.
    const found = screen
      .getAllByRole('listitem')
      .find((card) => within(card).queryByText(name) !== null);
    if (found === undefined) {
      throw new Error(`no card says ${name}`);
    }

    return found;
  };

  it('says one platform and one region for a connection on every surface, what its labels state and never what the cluster reports: the cell, the card, the quick view, the folder rule, the facet and the search; the version stays the cluster\'s, last known once it is not connected; what the labels do not state is not known', async () => {
    const made = [
      connection('live', 'connected', {}, { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }),
      connection('gone', 'disconnected', {}, { 'kubernetes.platform': 'eks' }),
      connection('blank', 'connected'),
    ];
    // The cluster of `live` says kind in eu-west-1; the labels say EKS in us-east-1.
    world.facts.live = { 'kubernetes.server.version': fact('current', 'v1.31.4-eks-aeac579'), 'kubernetes.distribution': fact('current', 'kind'), 'kubernetes.platform': fact('current', 'kind'), 'cloud.region': fact('current', 'eu-west-1') };
    world.facts.gone = { 'kubernetes.server.version': fact('stale', 'v1.30.2+k3s1'), 'kubernetes.distribution': fact('stale', 'k3s'), 'cloud.region': fact('stale', 'eu-central-1') };
    world.facts.blank = { 'kubernetes.distribution': fact('current', 'kind'), 'cloud.region': fact('current', 'eu-west-1') };
    world.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'EKS', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } }] }).window();
    const { moveTo } = mount(ConnectionsList, ready(...made), {}, { inspector: { show: put } });
    await settle();

    const [live, gone, blank] = ['live', 'gone', 'blank'].map(rowNamed);
    expect(within(live).getByText('us-east-1')).toBeInTheDocument();
    expect(within(live).queryByText('eu-west-1')).toBeNull();
    expect(within(live).getByText('v1.31.4')).toHaveAttribute('data-ov-tip', 'v1.31.4-eks-aeac579');
    expect(within(gone).getByText('v1.30.2')).toHaveAttribute('data-last-known');
    const noRegion = 'Region: Not stated';
    expect(within(gone).getByRole('img', { name: noRegion })).toBeInTheDocument();
    expect(within(blank).getByRole('img', { name: noRegion })).toBeInTheDocument();

    await choose('live', 'Quick view');
    expect(held.record?.rows).toEqual(expect.arrayContaining([{ label: 'Platform', value: 'EKS' }, { label: 'Region', value: 'us-east-1' }, { label: 'Folders', value: 'EKS (by rule)' }]));
    for (const search of [{ query: 'platform:eks' }, { platform: ['EKS'] }]) {
      moveTo(paramsOf({ ...placeOf({}), ...search }));
      expect(names()).toEqual(['gone', 'live']);
    }

    cleanup();
    mountCards(ready(...made));
    const [liveCard, goneCard, blankCard] = ['live', 'gone', 'blank'].map(cardNamed);
    expect(within(liveCard).getByText('EKS')).not.toHaveAttribute('data-last-known');
    expect(within(liveCard).queryByText('kind')).toBeNull();
    expect(within(goneCard).getByText('EKS')).not.toHaveAttribute('data-last-known');
    expect(within(blankCard).getByRole('img', { name: 'Platform: Not stated' })).toBeInTheDocument();
  });
});

describe('the page of all the connections', () => {
  it('draws the connections as a table and as cards, counts them in the strip and in the footer, and narrows them by the state the route says and by a search: what is left is said as how many of how many, and a search that finds none says so', () => {
    const view = ready(
      connection('north', 'connected', { description: 'Fixture · north' }),
      connection('south', 'unauthorized', { reason: 'The connection needs you to sign in.' }),
      connection('west', 'disconnected', { description: 'Fixture · west' }),
    );
    const { setParams } = mount(ConnectionsList, view);

    expect(screen.getByRole('heading', { level: 1, name: 'Connections' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All 3' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Connected 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Needs attention 1' })).toBeInTheDocument();
    expect(footer()).toHaveTextContent('3 connections');
    expect(rowsOf()).toHaveLength(3);

    // What the person chooses in the strip is a place of the page, a step of the tab's history (Back returns to the filter it left): the page asks the window for it, and the route the window gives is what narrows.
    fireEvent.click(screen.getByRole('button', { name: 'Needs attention 1' }));
    expect(setParams.mock.calls).toEqual([[{ state: 'attention' }, { history: 'push' }]]);
    expect(screen.getByRole('button', { name: 'Needs attention 1' })).toHaveAttribute('aria-pressed', 'true');
    expect(rowsOf()).toHaveLength(1);
    expect(within(rowsOf()[0]).getByText('Needs sign-in')).toBeInTheDocument();
    expect(footer()).toHaveTextContent('1 of 3 connections');

    // All is the place with no state.
    fireEvent.click(screen.getByRole('button', { name: 'All 3' }));
    expect(setParams).toHaveBeenLastCalledWith({}, { history: 'push' });
    expect(rowsOf()).toHaveLength(3);

    const search = screen.getByRole('searchbox', { name: 'Search connections' });
    fireEvent.change(search, { target: { value: 'FIXTURE west' } });
    expect(rowsOf()).toHaveLength(1);
    expect(within(rowsOf()[0]).getByText('Fixture · west')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'nowhere' } });
    expect(screen.getByText('No Connections match')).toBeInTheDocument();
    expect(footer()).toHaveTextContent('0 of 3 connections');
    fireEvent.change(search, { target: { value: '' } });

    // The search and the switch are places of the page too, and take its own entry of the history: a choice among them is no step back.
    expect(setParams.mock.calls.slice(2)).toEqual([[{ search: 'FIXTURE west' }], [{ search: 'nowhere' }], [{}]]);
    // The same connections as cards: the name, the state, the line under them and the buttons, with the border telling the one that needs attention.
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(setParams).toHaveBeenLastCalledWith({ presentation: 'cards' });
    const cards = within(screen.getByRole('list', { name: 'Connections' })).getAllByRole('listitem');
    expect(cards).toHaveLength(3);
    const [north, south] = cards.map((card) => within(card));
    expect(north.getByText('Fixture · north')).toBeInTheDocument();
    expect(north.getByText('Connected')).toBeInTheDocument();
    expect(north.getByRole('button', { name: 'Open' })).toBeInTheDocument();
    expect(south.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(cards[1]?.querySelector('[data-ov-part="resource-card"]')).toHaveAttribute('data-ov-tone', 'warning');
    expect(cards[0]?.querySelector('[data-ov-part="resource-card"]')).not.toHaveAttribute('data-ov-tone');
    // The table is the default, so it is no parameter.
    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    expect(setParams).toHaveBeenLastCalledWith({});
  });

  it('has a facet of the platform, and one of the region where most connections state one, each listing the values the connections have with how many; narrows by the values the route says; and heads the cards by platform when more than one is present, the connections that state none last', () => {
    const states = { 'kubernetes.platform': 'eks', 'cloud.provider': 'aws' };
    const view = ready(
      connection('alpha', 'connected', {}, { ...states, 'cloud.region': 'us-east-1' }),
      connection('bravo', 'unauthorized', {}, { ...states, 'cloud.region': 'us-east-2' }),
      connection('charlie', 'unreachable', {}, { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east1' }),
      connection('delta', 'disconnected', {}, { 'kubernetes.platform': 'kind' }),
      connection('echo', 'disconnected'),
    );
    const { setParams, moveTo } = mount(ConnectionsList, view);

    // Both facets say what narrows nothing; the platform's values are the ones the connections have, in the order of the words, with their counts.
    expect(screen.getByRole('combobox', { name: 'Platform' })).toHaveTextContent('All platforms');
    expect(screen.getByRole('combobox', { name: 'Region' })).toHaveTextContent('All regions');
    fireEvent.click(screen.getByRole('combobox', { name: 'Platform' }));
    const options = screen.getAllByRole('option');
    expect(options).toEqual(['All platforms', 'EKS 2 connections', 'GKE 1 connection', 'kind 1 connection'].map((name) => screen.getByRole('option', { name })));

    // Choosing a value is a place of the page, and takes the page's own entry of the tab's history (the default of the call): a choice among values is no step back. The page there narrows, and its picker, which is open, stays.
    fireEvent.click(screen.getByRole('option', { name: 'EKS 2 connections' }));
    expect(setParams.mock.lastCall).toEqual([{ platform: 'EKS' }]);
    moveTo({ platform: 'EKS', region: 'us-east-2' });
    expect(rowsOf().map((row) => within(row).getAllByRole('button')[0]?.textContent)).toEqual(['bravo']);
    expect(footer()).toHaveTextContent('1 of 5 connections');
    expect(screen.getByRole('combobox', { name: 'Platform' })).toHaveTextContent('1 selected');
    expect(screen.getByRole('listbox', { name: 'Platform' })).toBeInTheDocument();

    // A region is a facet only where most connections state one: three of five do here, and none of two does.
    cleanup();
    mount(ConnectionsList, ready(connection('one', 'connected', {}, { 'kubernetes.platform': 'kind' }), connection('two', 'connected')));
    expect(screen.getByRole('combobox', { name: 'Platform' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Region' })).toBeNull();

    // The cards are grouped by platform, each group headed by the platform's words (and a line that says how many it holds), and the connections that state none are the last group.
    cleanup();
    mountCards(view);
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual(['EKS', 'GKE', 'kind', 'Not detected']);
    const groups = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.closest('section') as HTMLElement);
    expect(groups.map((group) => [within(group).getAllByRole('listitem').length, group.textContent?.includes(' connection')])).toEqual([[2, true], [1, true], [1, true], [1, true]]);
    expect(groups[0]).toHaveTextContent('2 connections');
    expect(groups[3]).toHaveTextContent('1 connection');

    // One platform among the connections is no grouping.
    cleanup();
    mountCards(view, { platform: 'EKS' });
    expect(screen.queryAllByRole('heading', { level: 2 })).toEqual([]);
  });

  it('keeps its Body when its place changes, whoever changes it (the strip, a facet, an entry of the sidebar, Back): the search field is the same one with its focus, and the text of the search, the cards and the order are what the place says, so that a place without them is the default', () => {
    const view = ready(
      connection('north', 'connected', { description: 'Fixture · north' }, { 'kubernetes.platform': 'kind' }),
      connection('south', 'unauthorized', { description: 'Fixture · south' }, { 'kubernetes.platform': 'eks' }),
      connection('west', 'disconnected', { description: 'Fixture · west' }),
    );
    const mine = { search: 'fixture', presentation: 'cards', sort: 'status:descending' };
    const { moveTo } = mount(ConnectionsList, view, mine);
    const search = screen.getByRole('searchbox', { name: 'Search connections' });
    search.focus();

    const places: readonly Params[] = [{ state: 'attention', ...mine }, { state: 'attention', platform: 'EKS', ...mine }, { platform: 'kind', ...mine }, mine];
    for (const place of places) {
      moveTo(place);
      expect(screen.getByRole('searchbox', { name: 'Search connections' })).toBe(search);
      expect(search).toHaveValue('fixture');
      expect(search).toHaveFocus();
      expect(screen.getByRole('radio', { name: 'Cards' })).toBeChecked();
      expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
    }
    // The text goes on narrowing what the new place leaves, and the order is the place's.
    moveTo({ platform: 'kind', ...mine });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(footer()).toHaveTextContent('1 of 3 connections');
    moveTo({ ...mine, presentation: 'table' });
    expect(screen.getByRole('columnheader', { name: /^Status/ })).toHaveAttribute('aria-sort', 'descending');

    // What the place does not say is the default: no text, the table, by name.
    moveTo({});
    expect(search).toHaveValue('');
    expect(screen.getByRole('radio', { name: 'Table' })).toBeChecked();
    expect(screen.getByRole('columnheader', { name: /^Connection/ })).toHaveAttribute('aria-sort', 'ascending');
  });
});

describe('the filters in force on the page of all the connections', () => {
  const four = () => {
    const eks = { 'kubernetes.platform': 'eks' };
    return ready(
      connection('alpha', 'connected', { description: 'Fixture · alpha' }, { ...eks, 'cloud.region': 'us-east-1' }),
      connection('bravo', 'unauthorized', { description: 'Fixture · bravo' }, { ...eks, 'cloud.region': 'us-east-2' }),
      connection('charlie', 'unreachable', { description: 'Fixture · charlie' }, { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east1' }),
      connection('delta', 'disconnected', { description: 'Fixture · delta' }, { 'kubernetes.platform': 'kind', 'cloud.region': 'us-east-1' }),
    );
  };
  const filed = () => {
    world.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'bravo', 'delta'] }] }).window();
  };
  const search = () => screen.getByRole('searchbox', { name: 'Search connections' });
  const applied = () => screen.queryByRole('group', { name: 'Applied filters' });
  /** What each chip of the row takes off, by the name of its Remove button. */
  const chips = () => within(applied() as HTMLElement).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
  const remove = (what: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Remove ${what}` }));
  };

  it('says each filter in force as a chip of its own: the folder, the search, then each value of the platform and of the region; a chip takes off only its own, the way the control that set it does (the folder as a step of the history, a value or the search as the facet\'s picker does), and the focus stays in the row; with none in force there is no row', async () => {
    filed();
    const { setParams } = mount(ConnectionsList, four(), { folder: 'f1', search: ' alpha ', platform: 'EKS,kind', region: 'us-east-1' });
    await settle();
    expect(chips()).toEqual(['Remove Folder: Production', 'Remove Search: alpha', 'Remove Platform: EKS', 'Remove Platform: kind', 'Remove Region: us-east-1']);
    expect(names()).toEqual(['alpha']);

    remove('Search: alpha');
    expect(setParams).toHaveBeenLastCalledWith({ folder: 'f1', platform: 'EKS,kind', region: 'us-east-1' });
    expect(search()).toHaveValue('');
    expect(names()).toEqual(['alpha', 'delta']);

    // The window gives the page the route it asked for, and the row follows it.
    const eks = screen.getByRole('button', { name: 'Remove Platform: EKS' });
    eks.focus();
    fireEvent.click(eks);
    expect(setParams).toHaveBeenLastCalledWith({ folder: 'f1', platform: 'kind', region: 'us-east-1' });
    expect(chips()).toEqual(['Remove Folder: Production', 'Remove Platform: kind', 'Remove Region: us-east-1']);
    expect(names()).toEqual(['delta']);
    expect(screen.getByRole('button', { name: 'Remove Platform: kind' })).toHaveFocus();

    remove('Region: us-east-1');
    expect(setParams).toHaveBeenLastCalledWith({ folder: 'f1', platform: 'kind' });
    remove('Folder: Production');
    expect(setParams).toHaveBeenLastCalledWith({ platform: 'kind' }, { history: 'push' });
    expect(chips()).toEqual(['Remove Platform: kind']);

    remove('Platform: kind');
    expect(setParams).toHaveBeenLastCalledWith({});
    expect(applied()).toBeNull();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    fireEvent.change(search(), { target: { value: '   ' } });
    expect(applied()).toBeNull();
  });

  it('reads the search as terms: each token is a chip of its own after the one for the free text, the list is narrowed by the folders\' evaluator and the footer says how many connections the search left out because a fact is not known; a chip takes only its own terms out of the text (quotes and spacing kept) and the focus stays in the row; an unknown field is searched as text', async () => {
    world.identities = diskOf({ version: 1, entries: { alpha: { tags: ['team a', 'prod'] } } }).window();
    const eks = { 'kubernetes.platform': 'eks' };
    const { setParams } = mount(ConnectionsList, ready(
      connection('alpha', 'connected', { description: 'Fixture · alpha' }, { ...eks, 'cloud.region': 'us-east-1' }),
      connection('bravo', 'unauthorized', { description: 'Fixture · bravo' }, { ...eks, 'cloud.region': 'us-east-2' }),
      connection('charlie', 'unreachable', { description: 'Fixture · charlie' }, { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east1' }),
      connection('echo', 'disconnected', { description: 'Fixture · echo foo:bar' }),
      connection('foxtrot', 'disconnected', { description: 'Fixture · foxtrot' }),
    ));
    await settle();
    const type = (text: string) => { fireEvent.change(search(), { target: { value: text } }); };
    expect(search()).toHaveAttribute('placeholder', 'Search, or platform:eks -tag:prod');

    type('platform:eks  -region:us-east-1 fixture');
    expect(chips()).toEqual(['Remove Search: fixture', 'Remove Platform: eks', 'Remove Not region: us-east-1']);
    expect(names()).toEqual(['bravo']);
    expect(footer()?.textContent).toContain('1 of 5 connections2 not known');

    const region = screen.getByRole('button', { name: 'Remove Not region: us-east-1' });
    region.focus();
    fireEvent.click(region);
    expect(setParams).toHaveBeenLastCalledWith({ search: 'platform:eks fixture' });
    expect(search()).toHaveValue('platform:eks fixture');
    expect(names()).toEqual(['alpha', 'bravo']);
    expect(screen.getByRole('button', { name: 'Remove Platform: eks' })).toHaveFocus();

    type('fixture tag:"team a"');
    expect(chips()).toEqual(['Remove Search: fixture', 'Remove Tag: team a']);
    expect(names()).toEqual(['alpha']);
    remove('Search: fixture');
    expect(setParams).toHaveBeenLastCalledWith({ search: 'tag:"team a"' });
    expect(names()).toEqual(['alpha']);

    type('platform:eks platform:gke');
    expect(chips()).toEqual(['Remove Platform: eks', 'Remove Platform: gke']);
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);

    type('foo:bar');
    expect(chips()).toEqual(['Remove Search: foo:bar']);
    expect(names()).toEqual(['echo']);
    expect(footer()?.textContent).toContain('foo: searched as text');
  });

  it('has Clear filters, which takes the saved view, the folder, the search and the values of every facet off in one step of the history and leaves the state the strip chose, and then there is no row', async () => {
    filed();
    const { setParams } = mount(ConnectionsList, four(), { state: 'connected', folder: 'f1', search: 'alpha', platform: 'EKS', region: 'us-east-1', environment: 'staging', presentation: 'cards', sort: 'status:descending', view: 'v1' });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    // How the connections are drawn and in what order are no filters: they stay.
    expect(setParams.mock.calls).toEqual([[{ state: 'connected', presentation: 'cards', sort: 'status:descending' }, { history: 'push' }]]);
    expect(search()).toHaveValue('');
    expect(applied()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Connected 1' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps what is typed in the search whatever the window does with the route: a call it ignores loses no letter, each call replaces the entry the tab is at (Back never steps back a letter), and the text is read back from the route only when something else moved it', () => {
    const { setParams, moveTo } = mount(ConnectionsList, four(), { search: 'fixture' });
    setParams.mockImplementation(() => undefined);
    fireEvent.change(search(), { target: { value: 'fixture a' } });
    fireEvent.change(search(), { target: { value: 'fixture al' } });
    expect(search()).toHaveValue('fixture al');
    expect(names()).toEqual(['alpha']);
    expect(setParams.mock.calls).toEqual([[{ search: 'fixture a' }], [{ search: 'fixture al' }]]);

    // Back: the window gives the page the route of the earlier entry, and the page says its text.
    moveTo({ search: 'fixture b' });
    expect(search()).toHaveValue('fixture b');
    expect(names()).toEqual(['bravo']);
  });

  it('presses no chip of the strip while a folder is open, since the folder is not one of its filters, and All while only a search or the facets narrow the list; a state the person chose stays pressed inside a folder', async () => {
    filed();
    const pressed = () => within(screen.getByRole('group', { name: 'Connection state' })).getAllByRole('button').filter((chip) => chip.getAttribute('aria-pressed') === 'true').map((chip) => chip.textContent);
    const { moveTo } = mount(ConnectionsList, four(), { platform: 'EKS', region: 'us-east-1' });
    await settle();
    fireEvent.change(search(), { target: { value: 'alpha' } });
    expect(pressed()).toEqual(['All 4']);
    moveTo({ folder: 'f1' });
    expect(pressed()).toEqual([]);
    moveTo({ folder: 'f1', state: 'connected' });
    expect(pressed()).toEqual(['Connected 1']);
  });
});

describe('the person\'s pins', () => {
  const OBSERVED = '2026-11-25T11:56:00Z';
  const said = (value: string) => ({ state: 'current' as const, value, observedAt: OBSERVED });
  const three = () => ready(connection('alpha', 'disconnected'), connection('bravo', 'connected'), connection('charlie', 'disconnected'));

  /** The host holds `stored` under the plugin's `organization.v1`, and this window is given the runtime's store of it. */
  const hostHolds = (stored?: unknown): Disk => {
    const disk = diskOf(stored);
    world.data = disk.window();
    return disk;
  };
  const cardNames = () => within(screen.getByRole('list', { name: 'Connections' })).getAllByRole('listitem').map((card) => within(card).getByRole('button', { name: /^More actions for / }).getAttribute('aria-label')?.replace('More actions for ', ''));

  it('pins from the menu of a row, in the mock\'s place after what opens the connection, and draws the pin beside the name and lists the connection first on the home page; unpins from the same menu; and the order of the pins is the order they were made in', async () => {
    const disk = hostHolds();
    world.folders = diskOf().window();
    mount(Home, three());
    await settle();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(screen.queryByRole('img', { name: 'Pinned' })).toBeNull();

    openMenu('charlie');
    expect(shapeOfMenu()).toEqual(['Connect and open', 'Open in new tab', '|', 'Pin', 'Folders', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    await choose('charlie', 'Pin');
    expect(disk.stored()).toEqual({ version: 1, pins: ['charlie'] });
    expect(names()).toEqual(['charlie', 'alpha', 'bravo']);
    expect(within(rowsOf()[0]).getByRole('img', { name: 'Pinned' })).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'Pinned' })).toHaveLength(1);

    await choose('bravo', 'Pin');
    expect(names()).toEqual(['charlie', 'bravo', 'alpha']);
    expect(openMenu('charlie').map((entry) => entry.textContent)).toContain('Unpin');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    await choose('charlie', 'Unpin');
    expect(disk.stored()).toEqual({ version: 1, pins: ['bravo'] });
    expect(names()).toEqual(['bravo', 'alpha', 'charlie']);
    expect(screen.getAllByRole('img', { name: 'Pinned' })).toHaveLength(1);
  });

  it('keeps the default order of the page of all the connections, by name with the arrow of the sort, and draws the pin beside the name there too; the pins lead only on the home page', async () => {
    const stored = { version: 1, pins: ['charlie', 'bravo'] };
    const view = ready(connection('alpha', 'disconnected'), connection('bravo', 'connected'), connection('charlie', 'disconnected'), connection('delta', 'disconnected'));
    hostHolds(stored);
    mount(ConnectionsList, view);
    await settle();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    expect(screen.getByRole('columnheader', { name: /^Connection/ })).toHaveAttribute('aria-sort', 'ascending');
    expect(rowsOf().map((row) => within(row).queryByRole('img', { name: 'Pinned' }) !== null)).toEqual([false, true, true, false]);

    // The header the person presses is the order then.
    fireEvent.click(screen.getByRole('button', { name: 'Connection' }));
    expect(names()).toEqual(['delta', 'charlie', 'bravo', 'alpha']);

    // The cards are in the same order as the table starts, and the home page is the one that puts the pins first, in the order they were pinned.
    cleanup();
    hostHolds(stored);
    mountCards(view);
    await settle();
    expect(cardNames()).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    cleanup();
    hostHolds(stored);
    mount(Home, view);
    await settle();
    expect(names()).toEqual(['charlie', 'bravo', 'alpha', 'delta']);
  });

  it('keeps a pin of a connection that is not listed (a kubeconfig that is away for a while): it has no row, and what is pinned and unpinned after it is written with it', async () => {
    const disk = hostHolds({ version: 1, pins: ['away', 'bravo'] });
    mount(Home, three());
    await settle();
    expect(names()).toEqual(['bravo', 'alpha', 'charlie']);
    expect(screen.getAllByRole('img', { name: 'Pinned' })).toHaveLength(1);

    await choose('charlie', 'Pin');
    expect(disk.stored()).toEqual({ version: 1, pins: ['away', 'bravo', 'charlie'] });
    await choose('bravo', 'Unpin');
    expect(disk.stored()).toEqual({ version: 1, pins: ['away', 'charlie'] });
  });

  it('follows what another window pins with no reload', async () => {
    const disk = hostHolds();
    mount(Home, three());
    await settle();

    const other = disk.window();
    other.subscribe(() => undefined);
    await act(async () => {
      await other.refresh();
      await other.swap(other.getSnapshot().revision, { version: 1, pins: ['bravo'] });
    });
    expect(names()).toEqual(['bravo', 'alpha', 'charlie']);
  });

  it('tells the one sentence of a change that did not come to be, as the page tells what a verb did not do; what it told is put away as the next change starts, and the item of a connection is unavailable while ITS change is being saved (and no other\'s); the changes are saved in the order they were made', async () => {
    const disk = hostHolds({ version: 1, pins: ['bravo'] });
    const window = disk.window();
    let failing = true;
    let held = Promise.withResolvers<void>();
    world.data = {
      ...window,
      swap: async (revision, value) => {
        if (failing) {
          return { kind: 'failed', error: new Error('no answer') };
        }

        await held.promise;
        return window.swap(revision, value);
      },
    };
    mount(Home, three());
    await settle();

    await choose('charlie', 'Pin');
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't pin charlie. ${SENTENCES.unsaved}`);
    expect(names()).toEqual(['bravo', 'alpha', 'charlie']);
    await choose('bravo', 'Unpin');
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't unpin bravo. ${SENTENCES.unsaved}`);

    // The next change starts, and the host does not answer yet: what was told of the last is gone, and the item of this connection waits for the host.
    failing = false;
    held = Promise.withResolvers<void>();
    fireEvent.click(item('charlie', 'Pin'));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(item('charlie', 'Pin')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // The item of another connection is available, and its change is saved after this one's.
    const alpha = item('alpha', 'Pin');
    expect(alpha.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(alpha);
    await settle();
    expect(disk.writes()).toBe(0);

    held.resolve();
    await settle();
    expect(disk.stored()).toEqual({ version: 1, pins: ['bravo', 'charlie', 'alpha'] });
    expect(names()).toEqual(['bravo', 'charlie', 'alpha']);
    expect(item('charlie', 'Unpin').getAttribute('aria-disabled')).toBeNull();
  });

  it('shows an empty organization with one sentence and offers no change when what is saved is of a later version or is not the shape of this version, and leaves what is saved as it was', async () => {
    for (const [stored, sentence] of [
      [{ version: 2, pins: ['bravo'], folders: [{ id: 'later' }] }, UNREADABLE.newer],
      [{ version: 1, pins: 'broken' }, UNREADABLE.malformed],
    ] as const) {
      const disk = hostHolds(stored);
      mount(Home, three());
      await settle();
      expect(screen.getByText(sentence)).toBeInTheDocument();
      expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
      expect(screen.queryByRole('img', { name: 'Pinned' })).toBeNull();

      // The item is there, and unavailable; pressing it writes nothing.
      const pin = item('bravo', 'Pin');
      expect(pin).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(pin);
      await settle();
      expect(disk.writes()).toBe(0);
      expect(disk.stored()).toEqual(stored);
      // The page of all the connections says the same.
      cleanup();
      mount(ConnectionsList, three());
      await settle();
      expect(screen.getByText(sentence)).toBeInTheDocument();
      expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
      cleanup();
    }
  });

  it('stays available while the host cannot read the key: the page says so in one sentence, pressing the item reads the key again first, and once it can be read the pin is made and the sentence goes with no reload', async () => {
    const disk = diskOf({ version: 1, pins: ['bravo'] });
    const inner = disk.window();
    let healed = false;
    let snapshot: runtime.PluginDataSnapshot = { phase: 'error', value: undefined, revision: '' };
    const listeners = new Set<() => void>();
    const tell = () => {
      for (const listener of [...listeners]) {
        listener();
      }
    };
    world.data = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => snapshot,
      refresh: async () => {
        if (healed) {
          await inner.refresh();
          snapshot = inner.getSnapshot();
          tell();
        }
      },
      swap: async (revision, value) => {
        const answer = await inner.swap(revision, value);
        snapshot = inner.getSnapshot();
        tell();
        return answer;
      },
    };
    mount(Home, three());
    await settle();

    // The page says it could not read the key, shows the host's order (nothing is known to be pinned) and does not lock the item.
    expect(screen.getByText(SENTENCES.unread)).toBeInTheDocument();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(item('charlie', 'Pin').getAttribute('aria-disabled')).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // It reads again and cannot: one sentence, and nothing is written.
    await choose('charlie', 'Pin');
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't pin charlie. ${SENTENCES.unread}`);
    expect(disk.writes()).toBe(0);

    // The host can read the key again (nobody told this window): the press reads it, and pins on what it read.
    healed = true;
    await choose('charlie', 'Pin');
    expect(disk.stored()).toEqual({ version: 1, pins: ['bravo', 'charlie'] });
    expect(names()).toEqual(['bravo', 'charlie', 'alpha']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(SENTENCES.unread)).toBeNull();
  });

  it('reads a document past a limit as it is, so that the person can unpin their way out of it: pinning one more is refused with one sentence and writes nothing, unpinning is made', async () => {
    const gone = Array.from({ length: LIMITS.pins + 76 }, (_, index) => `gone-${String(index)}`);
    const disk = hostHolds({ version: 1, pins: [...gone, 'bravo'] });
    mount(Home, three());
    await settle();
    expect(names()).toEqual(['bravo', 'alpha', 'charlie']);
    expect(screen.queryByText(/saved organization/)).toBeNull();

    await choose('alpha', 'Pin');
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't pin alpha. ${REFUSED.pins}`);
    expect(disk.writes()).toBe(0);

    await choose('bravo', 'Unpin');
    expect(disk.stored()).toEqual({ version: 1, pins: gone });
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('draws none of it where the host has no `pluginData` (a host that predates it): no item in the menu, no pin, no sentence, and the host\'s order', async () => {
    mount(Home, three());
    await settle();
    openMenu('bravo');
    expect(shapeOfMenu()).toEqual(['Open', 'Open in new tab', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(screen.queryByRole('img', { name: 'Pinned' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button', { name: 'More actions for Kubernetes' })).toBeNull();
  });

  it('gives a contributor none of it: the facts of the connection menu are the five keys of the point and no more, for a connection that is pinned and was opened lately', async () => {
    hostHolds({ version: 1, pins: ['north'] });
    world.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Planted-Folder-9c1e', members: ['north'] }] }).window();
    world.recent = diskOf({ version: 1, entries: [{ key: 'north', at: 1_735_000_123_456, count: 3 }] }).window();
    world.facts.north = { 'kubernetes.server.version': said('v1.35.0'), 'kubernetes.capabilities': said('argo') };
    const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
    mount(Home, ready(connection('north', 'connected', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1', 'kubeconfig.cluster': 'Planted-Cluster-4d2f', 'kubeconfig.user': 'Planted-User-4d2f', 'kubernetes.server': 'https://planted-4d2f.example.test', 'kubeconfig.path': '/planted-4d2f/config', 'kubernetes.namespace': 'planted-4d2f' })), {}, { extensions: { menu } });
    await settle();
    openMenu('north');

    const FIVE = ['clusterCapabilities', 'kubernetesVersion', 'provider', 'region', 'state'];
    const [outlet] = menu.mock.lastCall ?? [];
    expect(Object.keys(connectionActions.protocol.fields).sort()).toEqual(FIVE);
    expect(Object.keys(outlet?.context ?? {}).sort()).toEqual(FIVE);
    // The labels the connection's own page draws (cluster, user, server, kubeconfig, namespace) are no fact either.
    expect(JSON.stringify(menu.mock.calls.map(([asked]) => asked))).not.toMatch(/pin|recent|opened|1735000123456|9c1e|4d2f/i);
  });
});

describe('the connections the person opened lately', () => {
  const five = () => ready(connection('alpha', 'disconnected'), connection('bravo', 'connected'), connection('charlie', 'disconnected'), connection('delta', 'disconnected'), connection('echo', 'unreachable'));

  /** The host holds the pins under `organization.v1` and the times of the opens under `recent.v1`, and this window is given the runtime's store of each. */
  const hostHolds = (pins: readonly string[], opened: ReadonlyArray<readonly [string, number]> = []) => {
    const organization = diskOf(pins.length === 0 ? undefined : { version: 1, pins });
    const recent = diskOf(opened.length === 0 ? undefined : { version: 1, entries: opened.map(([key, at]) => ({ key, at })) });
    world.data = organization.window();
    world.recent = recent.window();
    return { organization, recent };
  };
  /** The chips of the strip, as the page draws them, in order. */
  const chips = () => screen.getAllByRole('button', { name: /^(All|Connected|Needs attention|Pinned|Recent) \d+$/ }).map((chip) => chip.getAttribute('aria-label') ?? chip.textContent);

  it('lists the connections on the home page as the mock does: the pinned in the order they were pinned, then the ones opened lately, the most recent first, then by name; a connection that is pinned and was opened lately is listed once, under the pinned; and the page reads and never writes', async () => {
    const { organization, recent } = hostHolds(['delta'], [['bravo', 100], ['delta', 300], ['echo', 200], ['away', 400]]);
    mount(Home, five());
    await settle();

    expect(names()).toEqual(['delta', 'echo', 'bravo', 'alpha', 'charlie']);
    expect(screen.getAllByRole('img', { name: 'Pinned' })).toHaveLength(1);
    // The time is not drawn: there is no "Last opened" column yet.
    expect(screen.queryByRole('columnheader', { name: /last opened/i })).toBeNull();
    expect(organization.writes() + recent.writes()).toBe(0);

    // Two pins lead in the order they were made, whatever the times say.
    cleanup();
    hostHolds(['charlie', 'delta'], [['bravo', 100], ['delta', 300], ['echo', 200]]);
    mount(Home, five());
    await settle();
    expect(names()).toEqual(['charlie', 'delta', 'echo', 'bravo', 'alpha']);
  });

  it('follows what another window records with no reload: the connection opened there leads the home page and has the Recent chip, which did not exist before', async () => {
    const { recent } = hostHolds([]);
    mount(Home, five());
    await settle();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);

    const other = recent.window();
    other.subscribe(() => undefined);
    await act(async () => {
      await other.refresh();
      await recordOpen(other, 'charlie', 5_000);
    });
    expect(names()).toEqual(['charlie', 'alpha', 'bravo', 'delta', 'echo']);
    expect(recent.stored()).toEqual({ version: 1, entries: [{ key: 'charlie', at: 5_000 }] });

    cleanup();
    world.recent = recent.window();
    mount(ConnectionsList, five());
    await settle();
    expect(chips()).toEqual(['All 5', 'Connected 1', 'Needs attention 1', 'Recent 1']);
  });

  it('has the chips Pinned and Recent on the page of all the connections only while they hold a connection, after Connected and Needs attention as the mock has them, each with its count; the counts are of every connection, whatever a search leaves', async () => {
    hostHolds([]);
    mount(ConnectionsList, five());
    await settle();
    expect(chips()).toEqual(['All 5', 'Connected 1', 'Needs attention 1']);

    cleanup();
    hostHolds(['delta'], [['bravo', 100], ['delta', 300], ['echo', 200], ['away', 400]]);
    mount(ConnectionsList, five());
    await settle();
    expect(chips()).toEqual(['All 5', 'Connected 1', 'Needs attention 1', 'Pinned 1', 'Recent 3']);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'echo' } });
    expect(chips()).toEqual(['All 5', 'Connected 1', 'Needs attention 1', 'Pinned 1', 'Recent 3']);
  });

  it('narrows to the pinned or the recent as the route says, keeps the page\'s order (by name), says the choice as a step of the tab\'s history, and goes back to every connection with All; the place is in the route, so a reload and Back return to it, and the page that is at it keeps its chip even when nothing is left to hold', async () => {
    hostHolds(['delta'], [['bravo', 100], ['delta', 300], ['echo', 200]]);
    const { setParams } = mount(ConnectionsList, five());
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Recent 3' }));
    expect(setParams.mock.calls).toEqual([[{ state: 'recent' }, { history: 'push' }]]);
    expect(screen.getByRole('button', { name: 'Recent 3' })).toHaveAttribute('aria-pressed', 'true');
    expect(names()).toEqual(['bravo', 'delta', 'echo']);
    expect(footer()).toHaveTextContent('3 of 5 connections');

    fireEvent.click(screen.getByRole('button', { name: 'Pinned 1' }));
    expect(setParams).toHaveBeenLastCalledWith({ state: 'pinned' }, { history: 'push' });
    expect(names()).toEqual(['delta']);
    // A facet chosen with the scope keeps it.
    fireEvent.click(screen.getByRole('button', { name: 'All 5' }));
    expect(setParams).toHaveBeenLastCalledWith({}, { history: 'push' });
    expect(names()).toHaveLength(5);

    // A place whose scope holds nothing (the last pin was taken off, or the route was typed): the chip is there and pressed, so what narrows the list can be seen and taken off; the list says nothing matches.
    cleanup();
    hostHolds([], []);
    mount(ConnectionsList, five(), { state: 'pinned' });
    await settle();
    expect(chips()).toEqual(['All 5', 'Connected 1', 'Needs attention 1', 'Pinned 0']);
    expect(screen.getByRole('button', { name: 'Pinned 0' })).toHaveAttribute('aria-pressed', 'true');
    expect(rowsOf()).toHaveLength(0);
    expect(footer()).toHaveTextContent('0 of 5 connections');
  });

  it('draws none of it where the host has no `pluginData` (a host that predates it): no chip, the host\'s order on both pages', async () => {
    mount(Home, five());
    await settle();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);
    cleanup();
    mount(ConnectionsList, five());
    await settle();
    expect(chips()).toEqual(['All 5', 'Connected 1', 'Needs attention 1']);
  });
});

describe('the person\'s tags, notes and avatar colors', () => {
  const four = () => ready(connection('alpha', 'disconnected'), connection('bravo', 'connected'), connection('charlie', 'disconnected'), connection('delta', 'unauthorized'));
  const hostHolds = (stored?: unknown): Disk => {
    const disk = diskOf(stored);
    world.identities = disk.window();
    return disk;
  };
  const sheet = () => screen.getByRole('dialog', { name: /^(Tags and note|Name and tags)$/ });
  /** The tile of a connection's row: its fill, and the color of it. */
  const tileOf = (name: string) => {
    const row = rowsOf().find((candidate) => within(candidate).queryByRole('button', { name, exact: true }) !== null);
    const tile = row?.querySelector('[data-ov-fill]');
    return [tile?.getAttribute('data-ov-fill'), tile?.getAttribute('data-ov-color')];
  };
  const search = (text: string) => {
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: text } });
  };

  it('has Edit tags… in the mock\'s place, after Pin and before the verbs; it opens the sheet for that connection, and the color saved there is the fill of its tile on the row, on the card and on the home page, while the others keep the tint of their names', async () => {
    const disk = hostHolds();
    world.data = diskOf().window();
    world.folders = diskOf().window();
    mount(Home, four());
    await settle();
    openMenu('charlie');
    expect(shapeOfMenu()).toEqual(['Connect and open', 'Open in new tab', '|', 'Pin', 'Folders', 'Edit tags…', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    await choose('charlie', 'Edit tags…');
    expect(within(sheet()).getByText('charlie')).toBeInTheDocument();
    expect(within(sheet()).queryByRole('textbox', { name: 'Display name' })).toBeNull();
    fireEvent.change(within(sheet()).getByRole('textbox', { name: 'Tags' }), { target: { value: 'prod' } });
    fireEvent.keyDown(within(sheet()).getByRole('textbox', { name: 'Tags' }), { key: 'Enter' });
    fireEvent.click(within(sheet()).getByRole('radio', { name: 'Purple' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Save' }));
    await settle();
    expect(disk.stored()).toEqual({ version: 1, entries: { charlie: { tags: ['prod'], color: 'purple' } } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(tileOf('charlie')).toEqual(['solid', 'purple']);
    expect(tileOf('alpha')[0]).toBe('tint');

    // The page of all the connections draws the same fill on the row and on the card; what is stored for a connection that is not listed is kept.
    cleanup();
    world.identities = diskOf({ version: 1, entries: { charlie: { tags: ['prod'], color: 'purple' }, away: { color: 'red' } } }).window();
    mount(ConnectionsList, four());
    await settle();
    expect(tileOf('charlie')).toEqual(['solid', 'purple']);
    expect(document.querySelectorAll('[data-ov-fill="solid"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    expect([...document.querySelectorAll('[data-ov-fill="solid"]')].map((tile) => tile.getAttribute('data-ov-color'))).toEqual(['purple']);
  });

  it('finds a connection by a tag or its note in the search of the page of all the connections, and says why in the second line of its row and of its card when nothing else of it holds the words; no tag is drawn otherwise', async () => {
    hostHolds({ version: 1, entries: { alpha: { tags: ['Team-Payments', 'eu'], note: 'secret-note' }, charlie: { tags: ['prod'] }, away: { tags: ['prod'] } } });
    mount(ConnectionsList, four());
    await settle();
    expect(screen.queryByText('Team-Payments')).toBeNull();

    search('PAYM');
    expect(names()).toEqual(['alpha']);
    expect(within(rowsOf()[0]).getByText('Tag: Team-Payments')).toBeInTheDocument();
    search('secret');
    expect(within(rowsOf()[0]).getByText('Note matches')).toBeInTheDocument();
    search('alp');
    expect(names()).toEqual(['alpha']);
    expect(screen.queryByText(/^(Tag: |Note matches)/)).toBeNull();

    search('prod');
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(within(screen.getByRole('list', { name: 'Connections' })).getByText('Tag: prod')).toBeInTheDocument();
  });

  it('draws none of it where the host has no `pluginData` (a host that predates it): no item in the menu, no color, no sentence', async () => {
    mount(Home, four());
    await settle();
    openMenu('bravo');
    expect(shapeOfMenu()).toEqual(['Open', 'Open in new tab', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    expect(tileOf('bravo')[0]).toBe('tint');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says one sentence in a notice when what is saved is of a later version or is not the shape of this version, shows no tag and no color, makes the item unavailable with that sentence as its tip and writes nothing; an entry that cannot be read makes the item of its connection alone unavailable, with its own reason', async () => {
    for (const [stored, sentence] of [
      [{ version: 2, entries: { alpha: { color: 'red', tags: ['prod'] } } }, IDENTITIES_UNREADABLE.newer],
      [{ version: 1, entries: 'broken' }, IDENTITIES_UNREADABLE.malformed],
    ] as const) {
      const disk = hostHolds(stored);
      mount(Home, four());
      await settle();
      expect(screen.getByText(sentence)).toBeInTheDocument();
      expect(tileOf('alpha')[0]).toBe('tint');
      const edit = item('bravo', 'Edit tags…');
      expect(edit).toHaveAttribute('aria-disabled', 'true');
      expect(edit).toHaveAttribute('data-ov-tip', sentence);
      fireEvent.click(edit);
      await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(disk.writes()).toBe(0);
      expect(disk.stored()).toEqual(stored);
      cleanup();
      mount(ConnectionsList, four());
      await settle();
      expect(screen.getByText(sentence)).toBeInTheDocument();
      cleanup();
    }

    const disk = hostHolds({ version: 1, entries: { bravo: { tags: 'broken' }, alpha: { color: 'red' } } });
    mount(Home, four());
    await settle();
    expect(screen.queryByText(IDENTITIES_UNREADABLE.newer)).toBeNull();
    const bravo = item('bravo', 'Edit tags…');
    expect(bravo).toHaveAttribute('aria-disabled', 'true');
    expect(bravo).toHaveAttribute('data-ov-tip', REFUSED_IDENTITY.entry);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(item('alpha', 'Edit tags…')).not.toHaveAttribute('aria-disabled');
    expect(disk.writes()).toBe(0);
  });

  it('reads the key again before it opens the editor when the host has not answered it, and says why in the notice of the page, as for a verb, when it still cannot: the editor never opens on what was not read (where the host can rename it opens all the same, the tags unavailable and the reason said, since the name needs none of it)', async () => {
    const inner = diskOf({ version: 1, entries: { alpha: { tags: ['prod'] } } }).window();
    let snapshot: runtime.PluginDataSnapshot = { phase: 'error', value: undefined, revision: '' };
    const listeners = new Set<() => void>();
    const refresh = vi.fn(async () => {
      await Promise.resolve();
    });
    world.identities = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => snapshot,
      refresh,
      swap: inner.swap,
    };
    mount(Home, four());
    await settle();
    await choose('alpha', 'Edit tags…');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't edit the tags of alpha.");
    expect(screen.getByRole('alert')).toHaveTextContent(SENTENCES.unread);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Once the host can read it, the same press opens the editor on what it read.
    refresh.mockImplementationOnce(async () => {
      await Promise.resolve();
      snapshot = { phase: 'ready', value: { version: 1, entries: { alpha: { tags: ['prod'] } } }, revision: 'rev-0' };
      for (const listener of listeners) {
        listener();
      }
    });
    await choose('alpha', 'Edit tags…');
    expect(within(sheet()).getByRole('button', { name: 'Remove prod' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    cleanup();
    snapshot = { phase: 'error', value: undefined, revision: '' };
    mount(Home, four(), {}, {}, true);
    await settle();
    await choose('alpha', 'Edit name and tags…');
    expect(within(sheet()).getByText(SENTENCES.unread)).toBeInTheDocument();
  });

  it('has Edit name and tags… where the host can rename: the editor starts from the name the host says (not the one the page made to tell two of one name apart) and sends the typed name to the host, with the key of the connection', async () => {
    hostHolds();
    const { rename } = mount(ConnectionsList, ready(connection('a', 'connected', { name: 'prod', description: 'EKS · us-east-1' }), connection('b', 'disconnected', { name: 'prod', description: 'EKS · eu-west-1' })), {}, {}, true);
    await settle();
    await choose('prod · EKS · us-east-1', 'Edit name and tags…');
    const field = within(sheet()).getByRole('textbox', { name: 'Display name' });
    expect(field).toHaveValue('prod');
    fireEvent.change(field, { target: { value: 'zulu production' } });
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Save' }));
    await settle();
    expect(rename).toHaveBeenCalledWith('a', 'zulu production');
  });

  it('shows the source\'s name as the name field\'s placeholder and offers Reset only while the connection is renamed (`sourceName` present); otherwise the placeholder is its own name and there is no Reset', async () => {
    hostHolds();
    const view = ready(connection('a', 'connected', { name: 'Alpha prod', sourceName: 'alpha' }), connection('b', 'connected', { name: 'bravo' }));
    for (const [who, placeholder, reset] of [['Alpha prod', 'alpha', true], ['bravo', 'bravo', false]] as const) {
      mount(ConnectionsList, view, {}, {}, true);
      await settle();
      await choose(who, 'Edit name and tags…');
      const field = within(sheet()).getByRole('textbox', { name: 'Display name' });
      fireEvent.change(field, { target: { value: '' } });
      expect(field).toHaveAttribute('placeholder', placeholder);
      fireEvent.change(field, { target: { value: 'typed' } });
      expect(within(sheet()).queryByRole('button', { name: 'Reset to original name' }) !== null).toBe(reset);
      cleanup();
    }
  });

  it('lets a host that can rename rename a connection whose tags cannot be edited, on either page: with no saved data kept at all, or data of a later version, the item is there, the editor has the tags unavailable, and Save sends the name alone, writing nothing', async () => {
    for (const Page of [Home, ConnectionsList]) {
      for (const kept of [undefined, { version: 2, entries: {} }]) {
        world.identities = undefined;
        const disk = kept === undefined ? undefined : hostHolds(kept);
        const { rename } = mount(Page, four(), {}, {}, true);
        await settle();
        await choose('alpha', 'Edit name and tags…');
        expect(within(sheet()).getByRole('textbox', { name: 'Tags' })).toHaveAttribute('aria-disabled', 'true');
        fireEvent.change(within(sheet()).getByRole('textbox', { name: 'Display name' }), { target: { value: 'Alpha' } });
        fireEvent.click(within(sheet()).getByRole('button', { name: 'Save' }));
        await settle();
        expect(rename).toHaveBeenCalledWith('alpha', 'Alpha');
        expect(disk?.writes() ?? 0).toBe(0);
        cleanup();
      }
    }
  });

  it('gives nobody else any of it: no tag, note, folder or view name, no search the page holds, appears in the facts of the connection menu (the five keys of the point) or in the console, through the menu, the editor (a name typed there goes to the host\'s rename and nowhere else), a save, a search, a folder\'s page and the saved views', async () => {
    const TAG = 'planted-tag-7f3a91';
    const NOTE = 'planted note c4d210 with words';
    const FOLDER = 'planted-folder-5be2c8';
    const TYPED = 'typed-folder-8d2f61';
    const RENAMED = 'renamed-folder-3a9c7e';
    const RULE = 'typed-rule-6e1b40';
    const PLANTED_VIEW = 'planted-view-2b7d93';
    const SEARCHED = 'searched-9c41de';
    const TOKENED = 'tokened-4be7a2';
    const TYPED_VIEW = 'typed-view-61e0a8';
    const RENAMED_VIEW = 'renamed-view-d4f07b';
    const NAMED = 'planted-name-b83e5d';
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        // What is logged is looked into: a document logged whole is a line that holds what is in it.
        logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' '));
      }),
    );
    try {
      const said = (value: string) => ({ state: 'current' as const, value, observedAt: '2026-11-25T11:56:00Z' });
      world.facts.north = { 'kubernetes.server.version': said('v1.35.0'), 'kubernetes.capabilities': said('argo') };
      const disk = hostHolds({ version: 1, entries: { north: { tags: [TAG], note: NOTE, color: 'red', environment: 'staging' } } });
      const filed = diskOf({ version: 1, folders: [{ id: 'f1', name: FOLDER, members: ['north'] }] });
      world.folders = filed.window();
      const shelf = diskOf({ version: 1, views: [{ id: 'v9', name: PLANTED_VIEW, search: SEARCHED }] });
      world.views = shelf.window();
      const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
      const { rename } = mount(ConnectionsList, ready(connection('north', 'connected', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1' })), { folder: 'f1' }, { extensions: { menu } }, true);
      await settle();
      search('planted-tag');
      expect(names()).toEqual(['north']);
      await choose('north', 'Edit name and tags…');
      expect(within(sheet()).getByRole('textbox', { name: /^Note/ })).toHaveValue(NOTE);
      fireEvent.change(within(sheet()).getByRole('textbox', { name: /^Note/ }), { target: { value: `${NOTE} again` } });
      fireEvent.change(within(sheet()).getByRole('textbox', { name: 'Display name' }), { target: { value: NAMED } });
      fireEvent.change(within(sheet()).getByRole('combobox', { name: 'Environment' }), { target: { value: 'testing' } });
      fireEvent.click(within(sheet()).getByRole('button', { name: 'Save' }));
      await settle();
      openMenu('north');
      expect(JSON.stringify(disk.stored())).toContain('again');
      expect(rename).toHaveBeenCalledWith('north', NAMED);
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Folders' }));
      expect(screen.getByRole('menuitemcheckbox', { name: FOLDER })).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: FOLDER }));
      await settle();
      expect(JSON.stringify(filed.stored())).toContain(FOLDER);
      // A name typed into the dialog is the person's too: it is written, and it goes nowhere else.
      fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
      fireEvent.click(screen.getByRole('menuitem', { name: 'Create folder…' }));
      fireEvent.change(within(screen.getByRole('dialog', { name: 'Create folder' })).getByRole('textbox', { name: 'Name' }), { target: { value: TYPED } });
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Create folder' })).getByRole('button', { name: 'Create' }));
      await settle();
      expect(JSON.stringify(filed.stored())).toContain(TYPED);
      // So is a name typed into the sheet of the open folder, and the question before it is deleted.
      fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit folder…' }));
      fireEvent.change(within(screen.getByRole('dialog', { name: 'Edit folder' })).getByRole('textbox', { name: /^Name/ }), { target: { value: RENAMED } });
      // A rule typed into it is the person's too.
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Edit folder' })).getByRole('button', { name: 'Add rule' }));
      fireEvent.change(within(screen.getByRole('dialog', { name: 'Edit folder' })).getByRole('combobox', { name: 'Rule 1 operator' }), { target: { value: 'contains' } });
      fireEvent.change(within(screen.getByRole('dialog', { name: 'Edit folder' })).getByRole('textbox', { name: 'Rule 1 value' }), { target: { value: RULE } });
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Edit folder' })).getByRole('button', { name: 'Save' }));
      await settle();
      expect(JSON.stringify(filed.stored())).toContain(RENAMED);
      expect(JSON.stringify(filed.stored())).toContain(RULE);
      fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete folder…' }));
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete folder' })).getByRole('button', { name: 'Delete' }));
      await settle();
      expect(JSON.stringify(filed.stored())).not.toContain(RENAMED);
      // A saved view is the person's too: the search the page holds when it is saved, the name typed into the dialog and the one it is renamed to are written, and go nowhere else.
      const viewItem = async (label: string, title: string, button: string, value: string) => {
        fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
        fireEvent.click(screen.getByRole('menuitem', { name: label }));
        fireEvent.change(within(screen.getByRole('dialog', { name: title })).getByRole('textbox', { name: 'Name' }), { target: { value } });
        fireEvent.click(within(screen.getByRole('dialog', { name: title })).getByRole('button', { name: button }));
        await settle();
      };
      search(`${SEARCHED} tag:"${TOKENED} quoted" -region:${TOKENED} -env:testing`);
      await viewItem('Save view…', 'Save view', 'Save', TYPED_VIEW);
      await viewItem('Rename view…', 'Rename view', 'Rename', RENAMED_VIEW);
      expect(JSON.stringify(shelf.stored())).toContain(RENAMED_VIEW);
      expect(JSON.stringify(shelf.stored())).not.toContain(TYPED_VIEW);
      expect(JSON.stringify(shelf.stored())).toContain(PLANTED_VIEW);

      const FIVE = ['clusterCapabilities', 'kubernetesVersion', 'provider', 'region', 'state'];
      expect(menu.mock.calls.length).toBeGreaterThan(1);
      for (const [outlet] of menu.mock.calls) {
        expect(Object.keys(outlet.context).sort()).toEqual(FIVE);
      }

      // Whatever the page handed the contributor (the point, its facts, the page's own items by their names, the name of the card), and whatever it wrote to the console, holds none of what the person wrote.
      const handed = JSON.stringify(menu.mock.calls.map(([asked, key, own, label]) => [asked, key, own.map((entry) => ('label' in entry ? entry.label : entry.id)), label]));
      for (const planted of [TAG, 'c4d210', 'planted note', FOLDER, TYPED, RENAMED, RULE, PLANTED_VIEW, SEARCHED, TOKENED, TYPED_VIEW, RENAMED_VIEW, 'staging', 'testing']) {
        expect(handed).not.toContain(planted);
        expect(logged.join('\n')).not.toContain(planted);
      }

      // The name the person typed went to the host's `rename` and nowhere else: no fact or item given to a contributor, no console line and no document holds it.
      for (const text of [handed, logged.join('\n'), JSON.stringify(disk.stored()), JSON.stringify(filed.stored()), JSON.stringify(shelf.stored())]) {
        expect(text).not.toContain(NAMED);
      }

      // The look at what is logged does see an object: a document logged whole would have been caught.
      console.error(disk.stored());
      expect(logged.join('\n')).toContain(TAG);
      expect(logged.join('\n')).toContain('testing');
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

describe('the environment the person chose', () => {
  const four = () => ready(connection('alpha', 'connected', { description: 'EKS · us-east-1' }), connection('bravo', 'unreachable', { reason: 'The server did not answer.' }), connection('charlie', 'disconnected', { description: 'kind' }), connection('delta', 'disconnected'));
  const LINES = ['Production · EKS · us-east-1', 'Staging · The server did not answer.', 'Unavailable environment · kind'];
  const said = () => rowsOf().map((row) => LINES.find((text) => within(row).queryByText(text) !== null));

  it('is said as the mock says it, in front of the second line of a row of the home page, of a row of the page of all the connections and of a card, and nowhere for a connection with none (a tag that says production is no environment); an id that a later build wrote is said as unavailable', async () => {
    world.identities = diskOf({ version: 1, entries: { alpha: { environment: 'production' }, bravo: { environment: 'staging' }, charlie: { environment: 'preproduction' }, delta: { tags: ['production'] } } }).window();
    mount(Home, four());
    await settle();
    expect(said()).toEqual([...LINES, undefined]);

    cleanup();
    mount(ConnectionsList, four());
    await settle();
    expect(said()).toEqual([...LINES, undefined]);
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    const cards = within(screen.getByRole('list', { name: 'Connections' }));
    expect(LINES.map((text) => cards.getByText(text))).toHaveLength(3);
    expect(cards.queryAllByText(/Production|Staging|Unavailable/)).toHaveLength(3);
  });

  it('has a facet of the environment that lists the choices some connection has, in the order of the choices and with how many (an id of a later build is no choice), narrows by the values the route says and says them as a chip', async () => {
    world.identities = diskOf({ version: 1, entries: { alpha: { environment: 'staging' }, bravo: { environment: 'production' }, charlie: { environment: 'preproduction' } } }).window();
    const { setParams, moveTo } = mount(ConnectionsList, four());
    await settle();
    const facet = () => screen.getByRole('combobox', { name: 'Environment' });
    fireEvent.click(facet());
    expect(screen.getAllByRole('option')).toEqual(['All environments', 'Production 1 connection', 'Staging 1 connection'].map((name) => screen.getByRole('option', { name })));
    fireEvent.click(screen.getByRole('option', { name: 'Staging 1 connection' }));
    expect(setParams.mock.lastCall).toEqual([{ environment: 'staging' }]);
    moveTo({ environment: 'staging' });
    expect(facet()).toHaveTextContent('1 selected');
    expect(names()).toEqual(['alpha']);
    expect(screen.getByRole('button', { name: 'Remove Environment: staging' })).toBeInTheDocument();
  });
});

describe('the person\'s folders', () => {
  const three = () => ready(connection('alpha', 'disconnected'), connection('bravo', 'connected'), connection('charlie', 'disconnected'));
  const hostHolds = (stored?: unknown): Disk => {
    const disk = diskOf(stored);
    world.folders = disk.window();
    return disk;
  };
  /** The items of the header's overflow menu, which the button named for the page opens. */
  const overflow = (title: string) => {
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${title}` }), { detail: 1 });
    return within(screen.getByRole('menu')).getAllByRole('menuitem');
  };
  const dialog = (name: string) => screen.getByRole('dialog', { name });
  /** Names the folder in the open dialog and presses Create. */
  const create = async (name: string) => {
    fireEvent.change(within(dialog('Create folder')).getByRole('textbox', { name: 'Name' }), { target: { value: name } });
    fireEvent.click(within(dialog('Create folder')).getByRole('button', { name: 'Create' }));
    await settle();
  };
  /** The Folders submenu of a connection, opened: each checkbox with whether it is checked. */
  const checks = (name: string) => {
    fireEvent.click(item(name, 'Folders'));
    return screen.getAllByRole('menuitemcheckbox').map((entry) => [entry.textContent, entry.getAttribute('aria-checked')]);
  };

  it('creates a folder from "Create folder…" in the header\'s overflow of both pages: the name field has the focus and Create waits for a name, the name is written as it is cleaned, one folder is made though Enter is pressed twice, each with an id of its own, and a name another folder has, whatever its case, is refused in the dialog', async () => {
    const disk = hostHolds();
    mount(Home, three());
    await settle();
    expect(overflow('Kubernetes').map((entry) => entry.textContent)).toEqual(['Create folder…']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create folder…' }));
    expect(within(dialog('Create folder')).getByRole('button', { name: 'Create' })).toHaveAttribute('aria-disabled', 'true');
    await create('  Payments \n team ');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(disk.stored()).toMatchObject({ version: 1, folders: [{ name: 'Payments team', members: [] }] });

    cleanup();
    mount(ConnectionsList, three());
    await settle();
    overflow('Connections');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create folder…' }));
    const field = within(dialog('Create folder')).getByRole('textbox', { name: 'Name' });
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('maxlength', '80');
    expect(within(dialog('Create folder')).queryByRole('button', { name: 'Copy saved data' })).toBeNull();
    await create('PAYMENTS TEAM');
    expect(within(dialog('Create folder')).getByRole('alert')).toHaveTextContent(REFUSED_FOLDER.duplicate);
    expect(disk.writes()).toBe(1);

    fireEvent.change(field, { target: { value: 'Staging' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.keyDown(field, { key: 'Enter' });
    await settle();
    expect(disk.writes()).toBe(2);
    const ids = [...JSON.stringify(disk.stored()).matchAll(/"id":"([0-9a-f]{24})"/g)].map(([, id]) => id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('has a Folders submenu in the row menu after Pin: a checkbox for each folder, checked where the connection is in it, that puts it in or takes it out by one change of that folder alone; an item for what cannot be read; and New folder…, which makes a folder holding this connection in one write', async () => {
    const broken = { id: 'bad' };
    const disk = hostHolds({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['bravo'] }, { id: 'f2', name: 'Payments', members: [] }, broken] });
    mount(Home, three());
    await settle();
    expect(checks('bravo')).toEqual([['Production', 'true'], ['Payments', 'false']]);
    expect(screen.getByRole('menuitem', { name: '1 unavailable folder' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Payments' }));
    await settle();
    expect(disk.stored()).toMatchObject({ folders: [{ members: ['bravo'] }, { members: ['bravo'] }, broken] });
    expect(checks('bravo')).toEqual([['Production', 'true'], ['Payments', 'true']]);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Production' }));
    await settle();
    expect(disk.stored()).toMatchObject({ folders: [{ members: [] }, { members: ['bravo'] }, broken] });

    const writes = disk.writes();
    checks('charlie');
    fireEvent.click(screen.getByRole('menuitem', { name: 'New folder…' }));
    await create('Staging');
    expect(disk.writes()).toBe(writes + 1);
    expect(disk.stored()).toMatchObject({ folders: [{}, {}, broken, { name: 'Staging', members: ['charlie'] }] });
  });

  it('lists in a folder the connections its rules say as well as the ones put there by hand, and the Folders submenu shows those ticked and unavailable with the reason "Added by a rule" (a press writes nothing) while the others stay as they were: a connection whose platform is not known is in by no rule, a negative one too, and keeps a hand-made membership', async () => {
    const disk = hostHolds({ version: 1, folders: [{ id: 'f1', name: 'EKS', members: ['charlie'], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } }, { id: 'f2', name: 'Not GKE', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'not-equals', value: 'GKE' }] } }, { id: 'f3', name: 'By hand', members: [] }] });
    const { moveTo } = mount(ConnectionsList, ready(connection('alpha', 'disconnected', {}, { 'kubernetes.platform': 'eks' }), connection('bravo', 'disconnected', {}, { 'kubernetes.platform': 'gke' }), connection('charlie', 'disconnected')), { folder: 'f1' });
    await settle();
    expect(names()).toEqual(['alpha', 'charlie']);
    const ticks = (name: string) => {
      fireEvent.click(item(name, 'Folders'));
      return screen.getAllByRole('menuitemcheckbox').map((entry) => [entry.textContent, entry.getAttribute('aria-checked'), entry.getAttribute('aria-disabled')]);
    };
    expect(ticks('alpha')).toEqual([['EKS', 'true', 'true'], ['Not GKE', 'true', 'true'], ['By hand', 'false', null]]);
    expect(screen.getByRole('menuitemcheckbox', { name: 'EKS' })).toHaveAccessibleDescription('Added by a rule');
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'EKS' }));
    await settle();
    expect(disk.writes()).toBe(0);
    expect(ticks('charlie')).toEqual([['EKS', 'true', null], ['Not GKE', 'false', null], ['By hand', 'false', null]]);
    moveTo({ folder: 'f2' });
    expect(names()).toEqual(['alpha']);
  });

  it('puts nothing in a folder by a tag rule, a negative one too, while the tags are not read: neither the submenu nor the page narrowed to the folder holds a connection in it by tags they have not read', async () => {
    hostHolds({ version: 1, folders: [{ id: 'f1', name: 'Quiet', members: [], rules: { mode: 'all', items: [{ field: 'tag', op: 'not-contains', value: 'prod' }] } }] });
    const tags = diskOf({ version: 1, entries: { alpha: { tags: ['prod'] } } }).window();
    world.identities = { ...tags, subscribe: () => () => undefined };
    mount(ConnectionsList, three());
    await settle();
    expect(checks('bravo')).toEqual([['Quiet', 'false']]);
    cleanup();
    mount(ConnectionsList, three(), { folder: 'f1' });
    await settle();
    expect(names()).toEqual([]);
  });

  it('narrows the page of all the connections to the members of the folder the route names, with a chip that takes the folder off (a step of the history); the strip leaves the folder; a folder that is not there keeps its chip and narrows nothing: the rest of the place applies', async () => {
    hostHolds({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'charlie', 'away'] }] });
    const { setParams } = mount(ConnectionsList, three(), { folder: 'f1' });
    await settle();
    expect(names()).toEqual(['alpha', 'charlie']);
    expect(footer()).toHaveTextContent('2 of 3 connections');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Folder: Production' }));
    expect(setParams).toHaveBeenLastCalledWith({}, { history: 'push' });
    fireEvent.click(screen.getByRole('button', { name: 'Connected 1' }));
    expect(setParams).toHaveBeenLastCalledWith({ state: 'connected' }, { history: 'push' });

    cleanup();
    hostHolds({ version: 1 });
    mount(ConnectionsList, three(), { folder: 'gone', state: 'connected' });
    await settle();
    expect(screen.getByRole('button', { name: 'Remove Folder: Missing folder' })).toBeInTheDocument();
    expect(names()).toEqual(['bravo']);
  });

  it('says the folder of the route is on its way, and not missing, until the folders have been read (a reload and a restored tab start so): the chip says only Folder and the page does not say that nothing matches; then both say what they are', async () => {
    hostHolds({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha'] }] });
    mount(ConnectionsList, three(), { folder: 'f1' });
    expect(screen.getByRole('button', { name: 'Remove Folder' })).toBeInTheDocument();
    expect(screen.queryByText(/no connections match/i)).toBeNull();
    expect(screen.queryByText(/missing folder/i)).toBeNull();
    await settle();
    expect(screen.getByRole('button', { name: 'Remove Folder: Production' })).toBeInTheDocument();
    expect(names()).toEqual(['alpha']);
  });

  it('has "Edit folder…" and "Delete folder…" in the header\'s overflow of the page of all the connections only while the folder the route names is read, the destructive one last behind the kit\'s separator: not at All, not on the home page, not for a folder that is not there; Edit waits until the connections are listed; with no saved data on the host there is no overflow at all', async () => {
    const shape = (title: string) => overflow(title).map((entry) => [entry.textContent, entry.getAttribute('aria-disabled')]);
    hostHolds({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha'] }] });
    mount(ConnectionsList, three(), { folder: 'f1' });
    await settle();
    expect(shape('Connections')).toEqual([['Create folder…', null], ['Edit folder…', null], ['Delete folder…', null]]);
    expect(within(screen.getByRole('menu')).getAllByRole('separator')).toHaveLength(1);

    for (const [Body, title, params] of [[ConnectionsList, 'Connections', {}], [ConnectionsList, 'Connections', { folder: 'gone' }], [Home, 'Kubernetes', {}]] as const) {
      cleanup();
      mount(Body, three(), params);
      await settle();
      expect(shape(title)).toEqual([['Create folder…', null]]);
    }

    cleanup();
    mount(ConnectionsList, { loaded: false, failed: false, connections: [] }, { folder: 'f1' });
    await settle();
    expect(shape('Connections')).toEqual([['Create folder…', null], ['Edit folder…', 'true'], ['Delete folder…', null]]);

    cleanup();
    world.folders = undefined;
    mount(ConnectionsList, three(), { folder: 'f1' });
    expect(screen.queryByRole('button', { name: 'More actions for Connections' })).toBeNull();
  });

  it('edits the open folder in a sheet that shows in its chip once saved, and deletes it behind a question: Cancel changes nothing, the page asks for the route without the folder (All) as Delete is pressed, so that it never says Missing folder of it, a failure stays in the question, and the connections stay', async () => {
    const disk = hostHolds({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'charlie'] }, { id: 'f2', name: 'Payments', members: ['bravo'] }] });
    const swap = vi.spyOn(world.folders as runtime.PluginData, 'swap');
    const { setParams, remove, moveTo } = mount(ConnectionsList, three(), { folder: 'f1' });
    await settle();
    overflow('Connections');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit folder…' }));
    expect(within(dialog('Edit folder')).getByRole('combobox', { name: 'Connections' })).toHaveTextContent('2 selected');
    // Every listed connection can be ticked, not only the ones the page shows narrowed to this folder.
    fireEvent.click(within(dialog('Edit folder')).getByRole('combobox', { name: 'Connections' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['alpha', 'bravo', 'charlie']);
    fireEvent.change(within(dialog('Edit folder')).getByRole('textbox', { name: /^Name/ }), { target: { value: 'Prod EU' } });
    fireEvent.click(within(dialog('Edit folder')).getByRole('button', { name: 'Save' }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(disk.stored()).toMatchObject({ folders: [{ name: 'Prod EU', members: ['alpha', 'charlie'] }, { name: 'Payments' }] });
    expect(screen.getByRole('button', { name: 'Remove Folder: Prod EU' })).toBeInTheDocument();

    const ask = () => {
      overflow('Connections');
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete folder…' }));
      return dialog('Delete folder');
    };
    expect(ask()).toHaveTextContent('Prod EU');
    expect(within(dialog('Delete folder')).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(dialog('Delete folder')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    ask();
    expect(setParams).not.toHaveBeenCalled();
    swap.mockResolvedValueOnce({ kind: 'failed', error: new Error('no answer') });
    fireEvent.click(within(dialog('Delete folder')).getByRole('button', { name: 'Delete' }));
    expect(setParams).toHaveBeenCalledOnce();
    expect(setParams).toHaveBeenCalledWith({});
    await settle();
    expect(dialog('Delete folder')).toHaveTextContent(SENTENCES.unsaved);
    fireEvent.click(within(dialog('Delete folder')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(disk.stored()).toMatchObject({ folders: [{ id: 'f2' }] });
    moveTo({});
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(remove).not.toHaveBeenCalled();
  });

  it('offers "Reset <name>…" in the overflow for each saved document that cannot be read, by its plain name, and for none that can: the dialog names it and offers to copy it, Reset swaps an empty one over the revision it showed and touches no other document, and a document that changed meanwhile closes the dialog and says so', async () => {
    const pinsDisk = diskOf({ version: 1, pins: ['kept'] });
    const foldersDisk = diskOf({ version: 1, folders: [] });
    const mine = foldersDisk.window();
    const swap = vi.spyOn(mine, 'swap');
    world.data = pinsDisk.window();
    world.folders = mine;
    world.identities = diskOf({ version: 1, entries: { alpha: { tags: ['prod'] } } }).window();
    mount(Home, three());
    await settle();
    expect(overflow('Kubernetes').map((entry) => entry.textContent)).toEqual(['Create folder…']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const later = { version: 2, folders: [{ id: 'f' }] };
      foldersDisk.plant(later);
      await settle();
      expect(item('alpha', 'Folders')).toHaveAttribute('aria-disabled', 'true');
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      expect(overflow('Kubernetes').map((entry) => [entry.textContent, entry.getAttribute('aria-disabled')])).toEqual([['Create folder…', 'true'], ['Reset folders…', null]]);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Reset folders…' }));
      fireEvent.click(within(dialog('Reset folders')).getByRole('button', { name: 'Copy saved data' }));
      await settle();
      expect(writeText).toHaveBeenCalledWith(JSON.stringify(later, null, 2));

      // Another window saves a document that can be read before Reset is pressed: nothing is swapped, the dialog closes and the page says the data changed.
      const other = foldersDisk.window();
      other.subscribe(() => undefined);
      const fixed = { version: 1, folders: [{ id: 'kept', name: 'Kept', members: [] }] };
      await act(async () => {
        await other.refresh();
        await other.swap(other.getSnapshot().revision, fixed);
      });
      fireEvent.click(within(dialog('Reset folders')).getByRole('button', { name: 'Reset folders' }));
      await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('alert')).toHaveTextContent(CHANGED);
      expect(foldersDisk.stored()).toEqual(fixed);

      foldersDisk.plant({ version: 1, folders: 'broken' });
      pinsDisk.plant({ version: 1, pins: 'broken' });
      await settle();
      expect(overflow('Kubernetes').map((entry) => entry.textContent)).toEqual(['Create folder…', 'Reset pins and the Connections card\'s collapse…', 'Reset folders…']);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Reset folders…' }));
      expect(dialog('Reset folders')).toHaveTextContent('Removes all saved folders on this computer.');
      const reset = within(dialog('Reset folders')).getByRole('button', { name: 'Reset folders' });
      fireEvent.click(reset);
      fireEvent.click(reset);
      await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(foldersDisk.stored()).toEqual({ version: 1, folders: [] });
      expect(pinsDisk.stored()).toEqual({ version: 1, pins: 'broken' });
      expect(swap).toHaveBeenCalledTimes(2);
      expect(overflow('Kubernetes').map((entry) => [entry.textContent, entry.getAttribute('aria-disabled')])).toEqual([['Create folder…', null], ['Reset pins and the Connections card\'s collapse…', null]]);
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});

describe('the person\'s saved views', () => {
  const eks = { 'kubernetes.platform': 'eks' };
  const four = () =>
    ready(
      connection('alpha', 'connected', { description: 'Fixture · alpha' }, { ...eks, 'cloud.region': 'us-east-1' }),
      connection('bravo', 'unauthorized', { description: 'Fixture · bravo' }, { ...eks, 'cloud.region': 'us-east-2' }),
      connection('charlie', 'unreachable', { description: 'Fixture · charlie' }, { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east1' }),
      connection('delta', 'disconnected', { description: 'Fixture · delta' }, { 'kubernetes.platform': 'kind', 'cloud.region': 'us-east-1' }),
    );
  /** What a view of the page holds, and the view of it (with a member of a later build, which every change keeps). */
  const mine = { state: 'attention', folder: 'f1', search: 'fixture', platform: 'EKS', region: 'us-east-2', sort: 'status:descending' };
  const view = { id: 'v1', name: 'EKS attention', ...mine, later: { kept: true } };
  const hostHolds = (stored: unknown = { version: 1, views: [view] }): Disk => {
    world.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'bravo', 'delta'] }] }).window();
    const disk = diskOf(stored);
    world.views = disk.window();
    return disk;
  };
  const tied = { ...mine, view: 'v1' };
  const applied = () => screen.queryByRole('group', { name: 'Applied filters' });
  const chips = () => within(applied() as HTMLElement).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
  const dialog = (name: string) => screen.getByRole('dialog', { name });
  /** The header's overflow of the page of all the connections: its items with whether each is unavailable. */
  const overflow = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => [entry.textContent, entry.getAttribute('aria-disabled')]);
  };
  const choose = async (label: string) => {
    overflow();
    fireEvent.click(screen.getByRole('menuitem', { name: label }));
    await settle();
  };
  /** Types the name into the open dialog and presses its button. */
  const named = (to: string, title: string, button: string) => {
    fireEvent.change(within(dialog(title)).getByRole('textbox', { name: 'Name' }), { target: { value: to } });
    fireEvent.click(within(dialog(title)).getByRole('button', { name: button }));
    return settle();
  };

  it('saves what the page holds under a name from "Save view…" in the overflow, and ties the page to it: only the members the route has a name for are written, as the route says them, and the chip says which view the page is; a name another view has, in any case, is refused in the dialog', async () => {
    const disk = hostHolds({ version: 1, views: [] });
    const page = { ...mine, presentation: 'cards', unrelated: 'x' };
    const { setParams } = mount(ConnectionsList, four(), page);
    await settle();
    expect(overflow()).toEqual([['Create folder…', null], ['Edit folder…', null], ['Save view…', null], ['Delete folder…', null]]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Save view…' }));
    expect(within(dialog('Save view')).getByRole('textbox', { name: 'Name' })).toHaveFocus();
    expect(within(dialog('Save view')).getByRole('textbox', { name: 'Name' })).toHaveAttribute('maxlength', '80');
    expect(within(dialog('Save view')).getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true');
    await named('  EKS \n attention ', 'Save view', 'Save');
    const { unrelated: _, ...held } = page;
    expect(disk.stored()).toEqual({ version: 1, views: [{ id: expect.stringMatching(/^[0-9a-f]{24}$/) as string, name: 'EKS attention', ...held }] });
    const id = (disk.stored() as { views: Array<{ id: string }> }).views[0]?.id;
    expect(setParams).toHaveBeenLastCalledWith({ ...held, view: id });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(chips()).toContain('Remove View: EKS attention');

    await choose('Save view…');
    await named('eks ATTENTION', 'Save view', 'Save');
    expect(within(dialog('Save view')).getByRole('alert')).toHaveTextContent(REFUSED_VIEW.duplicate);
    expect(disk.writes()).toBe(1);
  });

  it('applies what the route says of a view: the folder, the search, the platform, the state and the order are back with the view\'s chip, and the page is not modified; what the person changes by hand (the search, the order) marks it modified and changes nothing that is stored, and changing it back takes the mark off', async () => {
    const disk = hostHolds();
    mount(ConnectionsList, four(), tied);
    expect(chips()).toEqual(['Remove View', 'Remove Folder', 'Remove Search: fixture', 'Remove Platform: EKS', 'Remove Region: us-east-2']);
    await settle();
    expect(chips()).toEqual(['Remove View: EKS attention', 'Remove Folder: Production', 'Remove Search: fixture', 'Remove Platform: EKS', 'Remove Region: us-east-2']);
    expect(names()).toEqual(['bravo']);
    expect(screen.getByRole('searchbox', { name: 'Search connections' })).toHaveValue('fixture');
    expect(screen.getByRole('button', { name: 'Needs attention 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('columnheader', { name: /^Status/ })).toHaveAttribute('aria-sort', 'descending');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'bravo' } });
    expect(chips()[0]).toBe('Remove View: EKS attention (modified)');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'fixture' } });
    expect(chips()[0]).toBe('Remove View: EKS attention');
    fireEvent.click(screen.getByRole('button', { name: 'Connection' }));
    expect(chips()[0]).toBe('Remove View: EKS attention (modified)');
    expect(disk.writes()).toBe(0);
  });

  it('applies the presentation of a view, and applies what it can of a view of a later build or an older route: a folder that is gone is said as the page says it and narrows nothing, and a state, a presentation and an order this build does not know are the default', async () => {
    hostHolds({ version: 1, views: [{ id: 'v1', name: 'Odd', state: 'bogus', folder: 'gone', presentation: 'debug', sort: 'nope', platform: 'EKS' }, { id: 'v2', name: 'Cards', presentation: 'cards' }] });
    const { moveTo } = mount(ConnectionsList, four(), { ...paramsOf(placeOf({ state: 'bogus', folder: 'gone', presentation: 'debug', sort: 'nope', platform: 'EKS' })), view: 'v1' });
    await settle();
    expect(chips()).toEqual(['Remove View: Odd', 'Remove Folder: Missing folder', 'Remove Platform: EKS']);
    expect(names()).toEqual(['alpha', 'bravo']);
    expect(screen.getByRole('radio', { name: 'Table' })).toBeChecked();
    expect(screen.getByRole('columnheader', { name: /^Connection/ })).toHaveAttribute('aria-sort', 'ascending');
    moveTo({ view: 'v2', presentation: 'cards' });
    expect(screen.getByRole('radio', { name: 'Cards' })).toBeChecked();
    expect(chips()).toEqual(['Remove View: Cards']);
  });

  it('says a view that is not there (another window deleted it, or a restored tab names one that is gone) as the page says a folder that is not: "Missing view", the strip of what to do is only Save view…, and its chip unties the page and changes nothing it shows', async () => {
    hostHolds({ version: 1, views: [] });
    const { setParams } = mount(ConnectionsList, four(), { platform: 'EKS', view: 'gone' });
    await settle();
    expect(chips()).toEqual(['Remove View: Missing view', 'Remove Platform: EKS']);
    expect(overflow().map(([label]) => label)).toEqual(['Create folder…', 'Save view…']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove View: Missing view' }));
    expect(setParams).toHaveBeenLastCalledWith({ platform: 'EKS' });
    expect(chips()).toEqual(['Remove Platform: EKS']);
    expect(names()).toEqual(['alpha', 'bravo']);
  });

  it('offers Rename view…, Replace with current view… and Delete view… only while the page is tied to a view; Replace writes the page\'s parameters over the view after a question (its name, id and what a later build added stay), Rename keeps the parameters, and Cancel changes nothing', async () => {
    const disk = hostHolds();
    mount(ConnectionsList, four(), tied);
    await settle();
    expect(overflow().map(([label]) => label)).toEqual(['Create folder…', 'Edit folder…', 'Save view…', 'Rename view…', 'Replace with current view…', 'Delete folder…', 'Delete view…']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Connection' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'bravo' } });
    expect(chips()[0]).toBe('Remove View: EKS attention (modified)');

    await choose('Replace with current view…');
    expect(within(dialog('Replace saved view')).getByText('EKS attention')).toBeInTheDocument();
    fireEvent.click(within(dialog('Replace saved view')).getByRole('button', { name: 'Cancel' }));
    expect(disk.writes()).toBe(0);
    await choose('Replace with current view…');
    fireEvent.click(within(dialog('Replace saved view')).getByRole('button', { name: 'Replace' }));
    await settle();
    expect(disk.stored()).toEqual({ version: 1, views: [{ id: 'v1', name: 'EKS attention', later: { kept: true }, state: 'attention', folder: 'f1', search: 'bravo', platform: 'EKS', region: 'us-east-2' }] });
    expect(chips()[0]).toBe('Remove View: EKS attention');
    expect(screen.queryByRole('dialog')).toBeNull();

    await choose('Rename view…');
    expect(within(dialog('Rename view')).getByRole('textbox', { name: 'Name' })).toHaveValue('EKS attention');
    await named('Attention on EKS', 'Rename view', 'Rename');
    expect(disk.stored()).toMatchObject({ views: [{ id: 'v1', name: 'Attention on EKS', search: 'bravo', later: { kept: true } }] });
    expect(chips()[0]).toBe('Remove View: Attention on EKS');
  });

  it('deletes the view behind a question and leaves the page as it is, no longer tied to a view: the page asks for the route without `view` as the question is confirmed, so that it never says it is a view that is gone, and the other views stay', async () => {
    const disk = hostHolds({ version: 1, views: [view, { id: 'v2', name: 'Other' }] });
    const { setParams } = mount(ConnectionsList, four(), tied);
    await settle();
    await choose('Delete view…');
    expect(within(dialog('Delete view')).getByText('EKS attention')).toBeInTheDocument();
    fireEvent.click(within(dialog('Delete view')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(setParams).toHaveBeenLastCalledWith(mine);
    expect(disk.stored()).toEqual({ version: 1, views: [{ id: 'v2', name: 'Other' }] });
    expect(chips()).toEqual(['Remove Folder: Production', 'Remove Search: fixture', 'Remove Platform: EKS', 'Remove Region: us-east-2']);
    expect(names()).toEqual(['bravo']);
    expect(overflow().map(([label]) => label)).toEqual(['Create folder…', 'Edit folder…', 'Save view…', 'Delete folder…']);
  });

  it('draws none of it where the host has no `pluginData`: no item, no chip, and the page still narrows by what its route says', async () => {
    mount(ConnectionsList, four(), tied);
    await settle();
    expect(screen.queryByRole('button', { name: 'More actions for Connections' })).toBeNull();
    expect(chips()).toEqual(['Remove Folder: Missing folder', 'Remove Search: fixture', 'Remove Platform: EKS', 'Remove Region: us-east-2']);
  });

  it('says one sentence in a notice when what is saved is of a later version, makes Save view… unavailable with it and offers Reset saved views…, which swaps an empty document and touches no other; an item that cannot be read is said as one unavailable view and kept by every change', async () => {
    const disk = hostHolds({ version: 2, views: [] });
    mount(ConnectionsList, four());
    await settle();
    expect(screen.getByText(VIEWS_UNREADABLE.newer)).toBeInTheDocument();
    expect(overflow()).toEqual([['Create folder…', null], ['Save view…', 'true'], ['Reset saved views…', null]]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reset saved views…' }));
    fireEvent.click(within(dialog('Reset saved views')).getByRole('button', { name: 'Reset saved views' }));
    await settle();
    expect(disk.stored()).toEqual({ version: 1, views: [] });
    expect(world.folders).toBeDefined();

    cleanup();
    const kept = hostHolds({ version: 1, views: [{ id: 'v1', name: 'A' }, 'broken'] });
    mount(ConnectionsList, four(), { view: 'v1' });
    await settle();
    expect(overflow()).toEqual([['Create folder…', null], ['Save view…', null], ['Rename view…', null], ['Replace with current view…', null], ['1 unavailable view', 'true'], ['Delete view…', null]]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await choose('Rename view…');
    await named('B', 'Rename view', 'Rename');
    expect(kept.stored()).toEqual({ version: 1, views: [{ id: 'v1', name: 'B' }, 'broken'] });
  });
});

describe('the cards of the home page', () => {
  const eks = { 'kubernetes.platform': 'eks' };
  const twelve = () => ready(...['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'].map((key) => connection(key, 'disconnected', {}, ['hotel', 'india', 'juliet', 'kilo'].includes(key) ? eks : {})));
  /** What the host holds: the person's pins and recent opens, their folders (one by hand, one by a rule and by hand, one empty) and six saved views; `over` replaces a document. */
  const documents = {
    organization: { version: 1, pins: ['kilo', 'bravo'] },
    recent: { version: 1, entries: [{ key: 'golf', at: 300 }, { key: 'lima', at: 200 }] },
    identities: { version: 1, entries: {} },
    folders: { version: 1, folders: [
      { id: 'f1', name: 'Fleet', members: ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'away'] },
      { id: 'f2', name: 'EKS', members: ['lima'], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } },
      { id: 'f3', name: 'Empty', members: [] },
    ] },
    views: { version: 1, views: [{ state: 'attention', platform: 'EKS' }, { presentation: 'cards' }, { search: 'prod' }, { region: 'eu-west-1' }, { sort: 'status:descending' }, {}].map((held, index) => ({ id: `v${String(index + 1)}`, name: ['EKS attention', 'Cards', 'Prod', 'Europe', 'Sorted', 'Sixth'][index], ...held })) },
  };
  const hostHolds = (over: Partial<Record<keyof typeof documents, unknown>> = {}) => {
    const held = { ...documents, ...over };
    const disks = [held.organization, held.recent, held.identities, held.folders, held.views].map((value) => diskOf(value));
    [world.data, world.recent, world.identities, world.folders, world.views] = disks.map((disk) => disk.window());
    return { pins: disks[0] as Disk, folders: disks[3] as Disk, views: disks[4] as Disk };
  };
  const headings = () => screen.queryAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
  const card = (title: string) => screen.getByRole('heading', { level: 2, name: title }).closest<HTMLElement>('[data-ov-part="section-card"]') as HTMLElement;
  const count = (title: string) => card(title).querySelector('[data-ov-part="count-box"]')?.textContent;
  const listed = (title: string) => within(within(card(title)).getByRole('region', { name: title })).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('button')[0]?.textContent);

  it('draws the mock\'s cards in its order, each with how many connections it holds and the first of them: all of them (pinned first, then the recent, then by name; eight), a folder each (five; by hand and by its rules, not what is kept for a connection that is not listed) and the saved views (five); a folder with none says why', async () => {
    hostHolds();
    mount(Home, twelve());
    await settle();

    expect(headings()).toEqual(['Connections', 'Fleet', 'EKS', 'Empty', 'Saved views']);
    expect([count('Connections'), count('Fleet'), count('EKS'), count('Empty'), count('Saved views')]).toEqual(['12', '6', '5', '0', '6']);
    expect(listed('Connections')).toEqual(['kilo', 'bravo', 'golf', 'lima', 'alpha', 'charlie', 'delta', 'echo']);
    expect(listed('Fleet')).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);
    expect(listed('EKS')).toEqual(['hotel', 'india', 'juliet', 'kilo', 'lima']);
    expect(within(card('Empty')).queryByRole('region')).toBeNull();
    expect(within(card('Empty')).getByText('No connections')).toBeInTheDocument();
    expect(within(card('Saved views')).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['EKS attention', 'Cards', 'Prod', 'Europe', 'Sorted']);
    expect(within(card('Saved views')).getByRole('list', { name: 'Saved views' })).toBeInTheDocument();
    fireEvent.click(within(card('Fleet')).getByRole('button', { name: 'Collapse Fleet' }));
    await settle();
    expect([within(card('Fleet')).queryByRole('region'), count('Fleet')]).toEqual([null, '6']);
  });

  it('links each card to the page of all the connections as the mock does, only when it holds more than it lists: the card of every connection above eight, a folder above five (and then narrowed to that folder), and each saved view by name, opening the page as the view says with its id', async () => {
    hostHolds();
    mount(Home, twelve());
    await settle();

    const to = (title: string) => within(card(title)).queryAllByRole('link').map((link) => link.getAttribute('href'));
    expect(to('Connections')).toEqual(['#/kubernetes/connections']);
    expect(within(card('Connections')).getByRole('link', { name: 'View all 12' })).toBeInTheDocument();
    expect(to('Fleet')).toEqual(['#/kubernetes/connections?folder=f1']);
    expect(within(card('Fleet')).getByRole('link', { name: 'View all 6' })).toBeInTheDocument();
    expect([to('EKS'), to('Empty')]).toEqual([[], []]);
    expect(to('Saved views')).toEqual(['state=attention&platform=EKS&view=v1', 'presentation=cards&view=v2', 'search=prod&view=v3', 'region=eu-west-1&view=v4', 'sort=status%3Adescending&view=v5'].map((query) => `#/kubernetes/connections?${query}`));
    expect(within(card('Saved views')).getByRole('link', { name: 'Europe' })).toBeInTheDocument();
  });

  it('draws no card but the connections\' where the host keeps no saved data, with no way to all of them while it lists them all (eight), and none at all while there is no connection (the empty state alone), whatever is saved', async () => {
    mount(Home, ready(...['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'].map((key) => connection(key, 'disconnected'))));
    expect(headings()).toEqual(['Connections']);
    expect(names()).toHaveLength(8);
    expect(screen.queryByRole('link', { name: /View all/ })).toBeNull();

    cleanup();
    hostHolds();
    mount(Home, ready());
    await settle();
    expect(headings()).toEqual([]);
    expect(screen.getByText('No connections found')).toBeInTheDocument();
  });

  it('draws the cards only once the host has answered the keys the rows are drawn from (the pins, the connections opened lately, the tags), so that none shows a wrong order or color first: none before the first read, and a folders or views key that has not answered leaves out its own cards (the views also wait for the folders, which are above them) and no others', async () => {
    hostHolds();
    mount(Home, twelve());
    expect(headings()).toEqual([]);
    await settle();
    expect(headings()).toHaveLength(5);

    for (const [key, drawn] of [['views', ['Connections', 'Fleet', 'EKS', 'Empty']], ['folders', ['Connections']], ['data', []], ['recent', []], ['identities', []]] as const) {
      cleanup();
      hostHolds();
      world[key] = { ...(world[key] as runtime.PluginData), subscribe: () => () => undefined };
      mount(Home, twelve());
      await settle();
      expect(headings()).toEqual(drawn);
    }
  });

  it('leaves out only the cards of a key that cannot be read (a later version, or not the shape of this one), and says why in a sentence: the folders when their key or the tags their rules read are, the saved views when theirs are; the connections stay, in the host\'s order when their pins and recent opens are not read', async () => {
    const later = { version: 2 };
    for (const [over, drawn, sentence] of [
      [{ folders: later }, ['Connections', 'Saved views'], FOLDERS_UNREADABLE.newer],
      [{ identities: later }, ['Connections', 'Saved views'], IDENTITIES_UNREADABLE.newer],
      [{ views: { version: 1, views: 'broken' } }, ['Connections', 'Fleet', 'EKS', 'Empty'], VIEWS_UNREADABLE.malformed],
      [{ organization: later, recent: { version: 1, entries: 'broken' } }, ['Connections', 'Fleet', 'EKS', 'Empty', 'Saved views'], UNREADABLE.newer],
    ] as const) {
      hostHolds(over);
      mount(Home, twelve());
      await settle();
      expect(headings()).toEqual(drawn);
      expect(screen.getByText(sentence)).toBeInTheDocument();
      expect(names().slice(0, 3)).toEqual('organization' in over ? ['alpha', 'bravo', 'charlie'] : ['kilo', 'bravo', 'golf']);
      cleanup();
    }
  });

  /** Opens the `…` of a card or a row and chooses an item of its menu; what the host answers is let in. */
  const pickAt = async (label: string, entry: string) => {
    fireEvent.click(screen.getByRole('button', { name: label }), { detail: 1 });
    fireEvent.click(screen.getByRole('menuitem', { name: entry }));
    await settle();
  };
  const said = () => document.querySelector('[role="status"]')?.textContent;
  const ids = (disk: Disk, key: 'folders' | 'views') => (disk.stored() as Record<typeof key, Array<{ id: string }>>)[key].map((entry) => entry.id);
  /** The items of the menu of a card or a row in order, each that is unavailable with its reason (the kit's `aria-description`), and its separators as `|`; the menu is closed again. */
  const shapeOf = (label: string) => {
    fireEvent.click(screen.getByRole('button', { name: label }), { detail: 1 });
    const shape = [...screen.getByRole('menu').querySelectorAll('[role="menuitem"], [role="separator"]')].map((entry) => (entry.getAttribute('role') === 'separator' ? '|' : entry.getAttribute('aria-disabled') === 'true' ? `${entry.textContent ?? ''} (${entry.getAttribute('aria-description') ?? ''})` : entry.textContent));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    return shape;
  };

  it('gives a folder\'s card and a saved view\'s row the `…` menu of the mock: Open, the editor, the moves and Delete behind separators, both moves always there so that no item changes place and the one the item cannot make unavailable with its reason (Already first, Already last: pressing it writes nothing); Open asks the host for the page of the folder or the view, and a host without `openPage` has no Open', async () => {
    const disks = hostHolds();
    const openPage = vi.fn();
    mount(Home, twelve(), {}, { openPage });
    await settle();

    expect(shapeOf('Actions for folder Fleet')).toEqual(['Open', 'Edit folder…', '|', 'Move up (Already first)', 'Move down', '|', 'Delete folder…']);
    expect(shapeOf('Actions for folder EKS')).toEqual(['Open', 'Edit folder…', '|', 'Move up', 'Move down', '|', 'Delete folder…']);
    expect(shapeOf('Actions for folder Empty')).toEqual(['Open', 'Edit folder…', '|', 'Move up', 'Move down (Already last)', '|', 'Delete folder…']);
    expect(shapeOf('Actions for view EKS attention')).toEqual(['Open', 'Rename…', '|', 'Move up (Already first)', 'Move down', '|', 'Delete…']);
    expect(shapeOf('Actions for view Sorted')).toEqual(['Open', 'Rename…', '|', 'Move up', 'Move down', '|', 'Delete…']);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for folder Fleet' }), { detail: 1 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move up' }));
    await settle();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(disks.folders.writes()).toBe(0);
    await pickAt('Actions for folder EKS', 'Open');
    await pickAt('Actions for view Cards', 'Open');
    expect(openPage.mock.calls).toEqual([[{ page: 'connections', params: { folder: 'f2' } }], [{ page: 'connections', params: { presentation: 'cards', view: 'v2' } }]]);

    cleanup();
    hostHolds({ folders: { version: 1, folders: documents.folders.folders.slice(0, 1) }, views: { version: 1, views: documents.views.views.slice(0, 1) } });
    mount(Home, twelve());
    await settle();
    expect([shapeOf('Actions for folder Fleet'), shapeOf('Actions for view EKS attention')]).toEqual([['Edit folder…', '|', 'Move up (Already first)', 'Move down (Already last)', '|', 'Delete folder…'], ['Rename…', '|', 'Move up (Already first)', 'Move down (Already last)', '|', 'Delete…']]);
  });

  it('moves a folder or a saved view one place from its menu: the saved order changes by that move alone, the cards, the Folders submenu of a row and a second window follow it, the focus stays on the moved item\'s `…` so that it can be pressed again, and the new place is said in a polite live region (the person\'s moves only)', async () => {
    const disks = hostHolds();
    mount(Home, twelve());
    await settle();
    const moved = (button: string) => expect(screen.getByRole('button', { name: button })).toHaveFocus();

    await pickAt('Actions for folder Fleet', 'Move down');
    expect([headings(), ids(disks.folders, 'folders'), said()]).toEqual([['Connections', 'EKS', 'Fleet', 'Empty', 'Saved views'], ['f2', 'f1', 'f3'], 'Fleet moved to position 2 of 3']);
    moved('Actions for folder Fleet');
    await pickAt('Actions for folder Fleet', 'Move down');
    expect([headings(), said()]).toEqual([['Connections', 'EKS', 'Empty', 'Fleet', 'Saved views'], 'Fleet moved to position 3 of 3']);
    moved('Actions for folder Fleet');
    await pickAt('Actions for folder Empty', 'Move up');
    expect([headings(), said()]).toEqual([['Connections', 'Empty', 'EKS', 'Fleet', 'Saved views'], 'Empty moved to position 1 of 3']);
    moved('Actions for folder Empty');
    await pickAt('Actions for view EKS attention', 'Move down');
    await pickAt('Actions for view Sorted', 'Move up');
    expect([within(card('Saved views')).getAllByRole('listitem').map((row) => row.textContent), ids(disks.views, 'views'), said()]).toEqual([['Cards', 'EKS attention', 'Prod', 'Sorted', 'Europe'], ['v2', 'v1', 'v3', 'v5', 'v4', 'v6'], 'Sorted moved to position 4 of 6']);
    moved('Actions for view Sorted');

    // The Folders submenu of a row lists them as they are now, and what another window moves shows with no reload and is not said.
    fireEvent.click(within(card('Connections')).getByRole('button', { name: 'More actions for alpha' }), { detail: 1 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Folders' }));
    expect(screen.getAllByRole('menuitemcheckbox').map((entry) => entry.textContent)).toEqual(['Empty', 'EKS', 'Fleet']);
    fireEvent.keyDown(screen.getAllByRole('menu')[1] as HTMLElement, { key: 'Escape' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await act(async () => {
      await changeFolders(disks.folders.window(), moveFolder('f1', 'up', 'f2'));
    });
    expect([headings(), said()]).toEqual([['Connections', 'Empty', 'Fleet', 'EKS', 'Saved views'], 'Sorted moved to position 4 of 6']);
  });

  it('makes the move on the order as the host holds it when it takes the change and not as the menu showed it: a move another window made already is not made twice, a move past a folder that is gone does nothing, and nothing is told, said or brought back', async () => {
    const disks = hostHolds();
    mount(Home, twelve());
    await settle();
    const meanwhile = (operation: FolderOperation) => act(async () => { await changeFolders(disks.folders.window(), operation); });
    const press = async (label: string, entry: string, operation: FolderOperation) => {
      fireEvent.click(screen.getByRole('button', { name: label }), { detail: 1 });
      await meanwhile(operation);
      fireEvent.click(screen.getByRole('menuitem', { name: entry }));
      await settle();
    };

    // Fleet's menu offers Move down past EKS, and another window makes that very move: Fleet is not moved on past Empty.
    await press('Actions for folder Fleet', 'Move down', moveFolder('f1', 'down', 'f2'));
    expect(ids(disks.folders, 'folders')).toEqual(['f2', 'f1', 'f3']);
    // Its Move up is past EKS, which is gone by then.
    await press('Actions for folder Fleet', 'Move up', deleteFolder('f2'));
    expect(ids(disks.folders, 'folders')).toEqual(['f1', 'f3']);
    expect([screen.queryByRole('alert'), said(), disks.folders.writes()]).toEqual([null, '', 2]);
  });

  it('opens the editors that exist from the menus, each for its own folder or view: Edit folder… the sheet, Delete folder… the question, Rename… and Delete… of a view their dialogs; each changes that folder or view and no other', async () => {
    const disks = hostHolds();
    mount(Home, twelve());
    await settle();

    await pickAt('Actions for folder EKS', 'Edit folder…');
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Edit folder' })).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await pickAt('Actions for folder Empty', 'Delete folder…');
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete folder' })).getByRole('button', { name: 'Delete' }));
    await settle();
    expect([headings(), ids(disks.folders, 'folders')]).toEqual([['Connections', 'Fleet', 'EKS', 'Saved views'], ['f1', 'f2']]);
    await pickAt('Actions for view Prod', 'Rename…');
    fireEvent.change(within(screen.getByRole('dialog', { name: 'Rename view' })).getByRole('textbox', { name: 'Name' }), { target: { value: 'Production' } });
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Rename view' })).getByRole('button', { name: 'Rename' }));
    await settle();
    await pickAt('Actions for view Europe', 'Delete…');
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete view' })).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(within(card('Saved views')).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['EKS attention', 'Cards', 'Production', 'Sorted', 'Sixth']);
    expect(ids(disks.views, 'views')).toEqual(['v1', 'v2', 'v3', 'v5', 'v6']);
  });

  it('tells in the page\'s notice a move or a collapse the host could not save, as it tells a verb that did not work, and says nothing of where the item is', async () => {
    hostHolds();
    vi.spyOn(world.folders as runtime.PluginData, 'swap').mockResolvedValue({ kind: 'failed', error: new Error('no answer') });
    mount(Home, twelve());
    await settle();

    await pickAt('Actions for folder Fleet', 'Move down');
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't move Fleet. ${SENTENCES.unsaved}`);
    fireEvent.click(within(card('EKS')).getByRole('button', { name: 'Collapse EKS' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't collapse EKS. ${SENTENCES.unsaved}`);
    expect([headings(), said()]).toEqual([['Connections', 'Fleet', 'EKS', 'Empty', 'Saved views'], '']);
  });

  it('remembers what the person collapsed and nothing else: a folder\'s card in its own object and the Connections card in the pins\' document, each by one member; a reload and another window show the cards as they were left; where the host keeps no saved data a card collapses for the page only', async () => {
    const disks = hostHolds();
    mount(Home, twelve());
    await settle();

    fireEvent.click(within(card('Fleet')).getByRole('button', { name: 'Collapse Fleet' }));
    fireEvent.click(within(card('Connections')).getByRole('button', { name: 'Collapse Connections' }));
    await settle();
    const [fleet = {}, ...others] = documents.folders.folders;
    expect(disks.folders.stored()).toEqual({ ...documents.folders, folders: [{ ...fleet, collapsed: true }, ...others] });
    expect(disks.pins.stored()).toEqual({ ...documents.organization, connectionsCollapsed: true });

    // A reload shows them as they were left, the others open; expanding writes back what was there before.
    cleanup();
    mount(Home, twelve());
    await settle();
    expect([within(card('Fleet')).queryByRole('region'), within(card('Connections')).queryByRole('region'), within(card('EKS')).queryByRole('region')?.getAttribute('aria-label')]).toEqual([null, null, 'EKS']);
    fireEvent.click(within(card('Fleet')).getByRole('button', { name: 'Expand Fleet' }));
    await settle();
    expect(disks.folders.stored()).toEqual(documents.folders);
    fireEvent.click(within(card('Connections')).getByRole('button', { name: 'Expand Connections' }));
    await settle();
    expect(disks.pins.stored()).toEqual(documents.organization);
    await act(async () => {
      await changeFolders(disks.folders.window(), editFolder('f2', { collapsed: true }));
    });
    expect(within(card('EKS')).queryByRole('region')).toBeNull();

    cleanup();
    world.data = world.recent = world.identities = world.folders = world.views = undefined;
    mount(Home, twelve());
    fireEvent.click(within(card('Connections')).getByRole('button', { name: 'Collapse Connections' }));
    expect(within(card('Connections')).queryByRole('region')).toBeNull();
    // None of the rest is there either: no `…`, no live region.
    expect([screen.queryByRole('button', { name: /^Actions for / }), document.querySelector('[role="status"]')]).toEqual([null, null]);
  });

  it('logs nothing and gives nobody the names the cards hold when the person moves, renames, collapses or deletes: the console stays silent through all of it', async () => {
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' ')); }));
    try {
      hostHolds();
      const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
      mount(Home, twelve(), {}, { extensions: { menu } });
      await settle();
      await pickAt('Actions for folder Fleet', 'Move down');
      await pickAt('Actions for view Cards', 'Move up');
      fireEvent.click(within(card('EKS')).getByRole('button', { name: 'Collapse EKS' }));
      await pickAt('Actions for folder Empty', 'Delete folder…');
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete folder' })).getByRole('button', { name: 'Delete' }));
      await settle();
      expect(logged).toEqual([]);
      // The contributors were asked for nothing: no menu of a folder or a view is theirs, and no card is.
      expect(menu).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

describe('the quick view of a connection', () => {
  const show = vi.fn<NonNullable<CustomPageContextV1['inspector']>['show']>(put);
  const last = () => show.mock.lastCall?.[0] ?? null;
  const quick = (Body: typeof Home | typeof ConnectionsList, view: ConnectionsViewV1, extensions?: CustomPageContextV1['extensions'], renames = false) => mount(Body, view, {}, { inspector: { show }, extensions }, renames);
  const choice = (name: string) => choose(name, 'Quick view');
  const holds = (store: 'data' | 'recent' | 'identities' | 'folders', value: unknown) => { const disk = diskOf(value); world[store] = disk.window(); return disk; };
  const said = (value: string) => ({ state: 'current' as const, value, observedAt: '2026-11-25T11:56:00Z' });
  beforeEach(() => { show.mockClear(); });

  it('says what the landing knows of the connection in the mock\'s order, as its row says it: state and sentence, facts, what the person wrote, its ID and the first action of its row', async () => {
    holds('data', { version: 1, pins: ['north'] });
    holds('identities', { version: 1, entries: { north: { tags: ['prod', 'payments'], note: 'Owned by the platform team.', environment: 'staging' } } });
    holds('folders', { version: 1, folders: [{ id: 'f1', name: 'Fleet', members: ['north'] }, { id: 'f2', name: 'EKS', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } }] });
    holds('recent', { version: 1, entries: [{ key: 'north', at: Date.UTC(2026, 10, 17, 2, 8, 30) }] });
    world.facts.north = { 'kubernetes.server.version': said('v1.35.0') };
    const { open } = quick(ConnectionsList, ready(connection('north', 'connected', { description: 'EKS · us-east-1' }, { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }), connection('south', 'unreachable', { reason: 'The server did not answer.' })));
    await settle();
    await choice('north');
    expect(last()).toEqual({
      title: 'north',
      icon: 'server',
      meta: 'EKS · us-east-1',
      status: { label: 'Connected', role: 'healthy' },
      rows: [{ label: 'Platform', value: 'EKS' }, { label: 'Kubernetes', value: 'v1.35.0' }, { label: 'Region', value: 'us-east-1' }, { label: 'Environment', value: 'Staging' }, { label: 'Last opened', value: '2026-11-17 02:08 UTC' }, { label: 'Pinned', value: 'Yes' }, { label: 'Folders', value: 'Fleet, EKS (by rule)' }, { label: 'Tags', value: ['prod', 'payments'] }, { label: 'Note', value: 'Owned by the platform team.' }, { label: 'Connection ID', value: 'north', mono: true, copy: true }],
      primary: { label: 'Open', onSelect: expect.any(Function), busy: false },
      menu: { id: expect.any(String), key: 'north' },
      onClose: expect.any(Function),
    });
    act(() => { last()?.primary?.onSelect(); });
    expect(open).toHaveBeenCalledWith('north', undefined);
    await choice('south');
    expect(last()).toMatchObject({ status: { label: 'Not responding', role: 'error' }, notice: { tone: 'error', message: 'The server did not answer.' }, primary: { label: 'Retry' }, rows: [{ label: 'Platform', value: 'Not stated' }, { label: 'Kubernetes', value: 'Not connected' }, { label: 'Region', value: 'Not stated' }, { label: 'Connection ID', value: 'south' }] });
  });

  it('never gives the host a record it refuses for what a person wrote or a kubeconfig said: forty tags and folders, a note of 5,000 characters, a name of 400, a reason that says nothing, a time no calendar has', async () => {
    holds('folders', { version: 1, folders: Array.from({ length: 40 }, (_, at) => ({ id: `f${String(at)}`, name: `Folder ${String(at)}`, members: ['north'] })) });
    holds('identities', { version: 1, entries: { north: { tags: Array.from({ length: 40 }, (_, at) => `tag-${String(at)}`), note: 'n'.repeat(5_000) } } });
    holds('recent', { version: 1, entries: [{ key: 'north', at: 1e300 }] });
    quick(ConnectionsList, ready(connection('north', 'unreachable', { name: 'a'.repeat(400), reason: 'r'.repeat(2_000) }), connection('south', 'unreachable', { reason: '   ' })));
    await settle();
    await choice('a'.repeat(400));
    expect(last()?.rows?.map(({ label }) => label)).toEqual(['Platform', 'Kubernetes', 'Region', 'Folders', 'Tags', 'Note', 'Connection ID']);
    expect(last()?.rows?.find(({ label }) => label === 'Tags')?.value).toHaveLength(16);
    await choice('south');
    expect(last()).toMatchObject({ title: 'south', notice: undefined });
  });

  it('follows the connection (state, what the host is doing, name, tags, folders), shows one at a time, ends with its connection and with Close, and stays ended; a place that leaves its row out changes nothing', async () => {
    world.facts.north = { 'kubernetes.server.version': said('v1.34.1') };
    world.idle.add('north');
    const tags = holds('identities', { version: 1, entries: { north: { tags: ['prod'] } } });
    const filed = holds('folders', { version: 1, folders: [{ id: 'f1', name: 'Fleet', members: [] }] });
    const { set } = quick(ConnectionsList, ready(connection('north', 'disconnected'), connection('south', 'disconnected')));
    await settle();
    await choice('north');
    expect(last()?.rows).toContainEqual({ label: 'Kubernetes', value: 'v1.34.1 (last known)' });
    act(() => { set(ready(connection('north', 'unauthorized', { name: 'north-prod', reason: 'Sign in.' }), connection('south', 'disconnected'))); });
    expect(last()).toMatchObject({ title: 'north-prod', status: { role: 'attention' }, notice: { message: 'Sign in.' }, primary: { label: 'Sign in' }, menu: { key: 'north' } });
    expect(last()?.rows).toContainEqual({ label: 'Connection ID', value: 'north', mono: true, copy: true });
    act(() => { set(ready(connection('north', 'unauthorized', { name: 'north-prod', busy: 'checking' }), connection('south', 'disconnected'))); });
    expect(last()).toMatchObject({ status: { label: 'Checking…', role: 'progress' }, primary: { busy: true, disabled: 'Checking…' } });
    act(() => { tags.plant({ version: 1, entries: { north: { tags: ['edge'] } } }); filed.plant({ version: 1, folders: [{ id: 'f1', name: 'Fleet', members: ['north'] }] }); });
    await settle();
    expect(last()?.rows).toEqual(expect.arrayContaining([{ label: 'Tags', value: ['edge'] }, { label: 'Folders', value: 'Fleet' }]));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'sou' } });
    expect(names()).toEqual(['south']);
    expect(held.record?.title).toBe('north-prod');
    await choice('south');
    expect(last()?.title).toBe('south');
    act(() => { set(ready(connection('north', 'connected'))); });
    expect(last()).toBeNull();
    act(() => { set(ready(connection('north', 'connected'), connection('south', 'disconnected'))); });
    expect(last()).toBeNull();
    await choice('south');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(last()).toBeNull();
    act(() => { set(ready(connection('north', 'connected'), connection('south', 'unreachable', { reason: 'Down.' }))); });
    expect(held.record).toBeNull();
  });

  it('is the first item of the menu of a row; More actions offers the page\'s own menu for that connection, the row\'s items, with the name and tags where the host renames', async () => {
    holds('data', { version: 1, pins: [] });
    holds('folders', { version: 1, folders: [{ id: 'f1', name: 'Fleet', members: [] }] });
    holds('identities', { version: 1, entries: {} });
    quick(Home, ready(connection('north', 'connected')), undefined, true);
    await settle();
    await choice('north');
    openMenu('north');
    const row = shapeOfMenu();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(row).toEqual(['Quick view', 'Open', 'Open in new tab', '|', 'Pin', 'Folders', 'Edit name and tags…', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }), { detail: 1 });
    expect(shapeOfMenu()).toEqual(row);
  });

  it('offers Quick view unavailable, saying why, where `hasRoom` says the window has no room for it, and as before where there is room or the host has no `hasRoom`', async () => {
    for (const [hasRoom, room] of [[undefined, true], [() => true, true], [() => false, false]] as const) {
      show.mockClear();
      mount(ConnectionsList, ready(connection('north', 'connected')), {}, { inspector: { show, hasRoom } });
      await settle();
      const entry = item('north', 'Quick view');
      expect(entry.getAttribute('aria-disabled')).toBe(room ? null : 'true');
      expect(entry.getAttribute('data-ov-tip')).toBe(room ? null : 'Window too narrow');
      fireEvent.click(entry);
      await settle();
      expect(show.mock.lastCall?.[0] != null).toBe(room);
      cleanup();
    }
  });

  it('gives nobody else any of it: the console stays silent, and a contributor asked through the row, through More actions and for a connection whose row the place left out has the five keys of the point and nothing the person wrote', async () => {
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' ')); }));
    try {
      holds('data', { version: 1, pins: ['north'] });
      holds('identities', { version: 1, entries: { north: { tags: ['planted-tag-7f3a91'], note: 'planted note c4d210' } } });
      holds('folders', { version: 1, folders: [{ id: 'f1', name: 'planted-folder-5be2c8', members: ['north'] }] });
      world.facts.north = { 'kubernetes.server.version': said('v1.35.0') };
      const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
      quick(ConnectionsList, ready(connection('north', 'connected', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1' }), connection('south', 'disconnected')), { menu });
      await settle();
      await choice('north');
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'sou' } });
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }), { detail: 1 });
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      const FIVE = ['clusterCapabilities', 'kubernetesVersion', 'provider', 'region', 'state'];
      expect(Object.keys(connectionActions.protocol.fields).sort()).toEqual(FIVE);
      expect(menu.mock.calls.map(([outlet]) => Object.keys(outlet.context).sort())).toEqual([FIVE, FIVE]);
      expect(JSON.stringify(menu.mock.calls.map(([asked, key, own, label]) => [asked, key, own.map((entry) => ('label' in entry ? entry.label : entry.id)), label]))).not.toMatch(/planted|c4d210/);
      expect(logged).toEqual([]);
      console.error({ held: 'planted-tag-7f3a91' });
      expect(logged.join('\n')).toContain('planted-tag-7f3a91');
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

describe('the columns of the table of all the connections', () => {
  const SCOPE = 'page:connections';
  const three = () =>
    ready(connection('alpha', 'connected', {}, { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }), connection('bravo', 'disconnected', {}, { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east1' }), connection('charlie', 'disconnected'));
  const DEFAULT = ['Connection', 'Status', 'Kubernetes', 'Region', 'Actions'];
  const CHOOSABLE = ['status', 'version', 'region', 'platform', 'environment', 'pinned', 'tags', 'folders', 'opened'];
  const headers = () => screen.getAllByRole('columnheader').map((head) => head.textContent);
  /** The cells of one column, a row each. */
  const column = (label: string) => rowsOf().map((row) => within(row).getAllByRole('cell')[headers().indexOf(label)] as HTMLElement);
  const trigger = () => screen.getByRole('button', { name: 'Columns' });
  const panel = () => screen.getByRole('dialog', { name: 'Columns' });
  const box = (name: string) => within(panel()).getByRole('checkbox', { name });
  const listed = () => [...panel().querySelectorAll('li[data-ov-column]')].map((item) => item.getAttribute('data-ov-column'));
  const factCells = (fact: string) => vi.mocked(FactValue).mock.calls.filter(([props]) => props.fact === fact).length;
  const overflow = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => [entry.textContent, entry.getAttribute('aria-disabled')]);
  };

  it('offers the kit\'s Columns chooser at the end of the toolbar, with every column but the buttons: the connection is in it as the one that cannot be hidden; it is there for the table only, and not where the host keeps no choices', () => {
    mount(ConnectionsList, three(), {}, { columns: fakeColumns().host });
    expect(headers()).toEqual(DEFAULT);
    expect(within(screen.getByRole('group', { name: 'Search, filter and view connections' })).getByRole('button', { name: 'Columns' })).toBeInTheDocument();
    fireEvent.click(trigger());
    expect(listed()).toEqual(['name', ...CHOOSABLE]);
    expect(within(panel()).queryByRole('checkbox', { name: 'Connection' })).toBeNull();
    expect(['Status', 'Kubernetes', 'Region'].map((name) => box(name).checked)).toEqual([true, true, true]);
    expect(['Platform', 'Environment', 'Pinned', 'Tags', 'Folders', 'Last opened'].map((name) => box(name).checked)).toEqual([false, false, false, false, false, false]);
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });

    // The cards have no columns; the choice is there when the table comes back.
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    expect(trigger()).toBeInTheDocument();
    cleanup();

    mount(ConnectionsList, three());
    expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
    expect(headers()).toEqual(DEFAULT);
  });

  it('draws a column that starts hidden in no cell, and draws its cells once the person shows it', () => {
    const store = fakeColumns();
    mount(ConnectionsList, three(), {}, { columns: store.host });
    expect([factCells('version'), factCells('region'), factCells('platform')]).toEqual([3, 3, 0]);
    expect(column('Kubernetes')).toHaveLength(3);
    expect(screen.queryByRole('columnheader', { name: 'Platform' })).toBeNull();

    fireEvent.click(trigger());
    fireEvent.click(box('Platform'));
    expect(headers()).toEqual(['Connection', 'Status', 'Kubernetes', 'Region', 'Platform', 'Actions']);
    expect(factCells('platform')).toBeGreaterThanOrEqual(3);
    expect(column('Platform').map((cell) => cell.textContent)).toEqual(['EKS', 'GKE', '—']);
  });

  it('draws the columns the host holds for the table, in the person\'s order, from its first draw', () => {
    mount(ConnectionsList, three(), {}, { columns: fakeColumns({ [SCOPE]: { order: ['name', 'tags', 'status', 'version'], hidden: ['version'] } }).host });
    expect(headers()).toEqual(['Connection', 'Tags', 'Status', 'Region', 'Actions']);
    expect(factCells('version')).toBe(0);
  });

  it('draws the cells of each column from what the row knows: the platform as the facts say it, the environment the person chose (one that a later build wrote is unavailable), the pin, the first tag and the count of the others (all of them in the tip and read by a screen reader), the folders the same way (by hand and by a rule) and when it was opened; what is none is the kit\'s dash, named for it', async () => {
    world.data = diskOf({ version: 1, pins: ['alpha'] }).window();
    world.identities = diskOf({ version: 1, entries: { alpha: { tags: ['prod', 'payments', 'eu'], environment: 'production' }, bravo: { environment: 'preproduction' } } }).window();
    world.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Fleet', members: ['alpha'] }, { id: 'f2', name: 'EKS', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } }] }).window();
    world.recent = diskOf({ version: 1, entries: [{ key: 'alpha', at: Date.now() - 3 * 86_400_000 - 1_000 }] }).window();
    const everything = ['name', 'status', 'version', 'region', 'platform', 'environment', 'pinned', 'tags', 'folders', 'opened'];
    mount(ConnectionsList, three(), {}, { columns: fakeColumns({ [SCOPE]: { order: everything } }).host });
    await settle();

    expect(headers()).toEqual(['Connection', 'Status', 'Kubernetes', 'Region', 'Platform', 'Environment', 'Pinned', 'Tags', 'Folders', 'Last opened', 'Actions']);
    expect(column('Platform').map((cell) => cell.textContent)).toEqual(['EKS', 'GKE', '—']);
    expect(column('Environment').map((cell) => cell.textContent)).toEqual(['Production', 'Unavailable environment', '—']);
    expect(column('Pinned')[0]).toHaveTextContent('Pinned');
    expect(within(column('Pinned')[1]).getByRole('img', { name: 'Not pinned' })).toBeInTheDocument();
    const [tags, folders] = [column('Tags')[0], column('Folders')[0]];
    expect([tags.textContent, tags.querySelector('[data-ov-tip]')?.getAttribute('data-ov-tip'), within(tags).getByText('+2')]).toEqual(['prod, payments, eu+2', 'prod, payments, eu', expect.anything()]);
    expect([folders.textContent, folders.querySelector('[data-ov-tip]')?.getAttribute('data-ov-tip')]).toEqual(['Fleet, EKS+1', 'Fleet, EKS']);
    expect(within(column('Last opened')[0]).getByText('3d')).toHaveAttribute('data-ov-tip', expect.stringMatching(/ UTC$/));
    for (const [label, none] of [['Tags', 'No tags'], ['Folders', 'No folders'], ['Last opened', 'Never opened']] as const) {
      expect(column(label).slice(1).map((cell) => within(cell).getByRole('img', { name: none }))).toHaveLength(2);
    }
  });

  it('is drawn once for a change of the table\'s own columns, keeps the choice in the host under the page\'s scope, and is not drawn at all for the change of another list\'s', () => {
    const store = fakeColumns();
    mount(ConnectionsList, three(), {}, { columns: store.host });
    fireEvent.click(trigger());
    commits.count = 0;
    fireEvent.click(box('Tags'));
    expect(commits.count).toBe(1);
    expect(headers()).toEqual(['Connection', 'Status', 'Kubernetes', 'Region', 'Tags', 'Actions']);
    expect(store.written).toEqual([{ scope: SCOPE, layout: expect.objectContaining({ hidden: expect.not.arrayContaining(['tags']) }) }]);
    expect(store.written[0]?.layout.order).toEqual(expect.arrayContaining(CHOOSABLE));

    commits.count = 0;
    act(() => {
      store.remote('type:kubernetes/k8s:/pods', { order: ['name', 'age'], hidden: ['age'] });
    });
    expect(commits.count).toBe(0);
    act(() => {
      store.remote(SCOPE, { order: ['name', 'status', 'version', 'region', 'tags'], hidden: ['status', 'version', 'region'] });
    });
    expect(commits.count).toBe(1);
    expect(headers()).toEqual(['Connection', 'Tags', 'Actions']);
  });

  it('holds the header until the host has read the choices, so that the columns drawn are the person\'s from the first frame, and draws the columns it declares, with the reason in the chooser, where the host cannot read them', () => {
    const store = fakeColumns({ [SCOPE]: { order: ['name', 'region', 'tags'], hidden: ['region'] } }, 'waiting');
    mount(ConnectionsList, three(), {}, { columns: store.host });
    expect(screen.getByRole('status', { name: 'Loading Connections' })).toBeInTheDocument();
    expect(screen.queryAllByRole('columnheader')).toEqual([]);
    fireEvent.click(trigger());
    expect(panel()).toHaveTextContent('Column choices are loading');
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    act(() => {
      store.answer();
    });
    expect(headers()).toEqual(['Connection', 'Status', 'Kubernetes', 'Tags', 'Actions']);
    cleanup();

    const failing = fakeColumns({ [SCOPE]: { order: ['name', 'region'], hidden: ['region'] } }, 'failed');
    mount(ConnectionsList, three(), {}, { columns: failing.host });
    expect(headers()).toEqual(DEFAULT);
    fireEvent.click(trigger());
    expect(panel()).toHaveTextContent('Column choices could not be read');
    fireEvent.click(box('Status'));
    expect(failing.written).toEqual([]);
    expect(headers()).toEqual(DEFAULT);
  });

  it('sorts by the column the route names only while that column is drawn, and by the name while it is hidden: the route keeps the choice for when it is shown again', () => {
    const store = fakeColumns({ [SCOPE]: { order: ['name', 'status', 'version', 'region'], hidden: ['status'] } });
    mount(ConnectionsList, ready(connection('alpha', 'disconnected'), connection('bravo', 'connected')), { sort: 'status:ascending' }, { columns: store.host });
    expect(headers()).toEqual(['Connection', 'Kubernetes', 'Region', 'Actions']);
    expect(names()).toEqual(['alpha', 'bravo']);
    expect(screen.getByRole('columnheader', { name: /^Connection/ })).toHaveAttribute('aria-sort', 'ascending');

    act(() => {
      store.remote(SCOPE, { order: ['name', 'status', 'version', 'region'], hidden: [] });
    });
    expect(headers()).toEqual(DEFAULT);
    expect(names()).toEqual(['bravo', 'alpha']);
    expect(screen.getByRole('columnheader', { name: /^Status/ })).toHaveAttribute('aria-sort', 'ascending');
  });

  it('has no Reset table layout in the overflow, whatever is chosen: the chooser resets, and the table\'s layout is not a document of the plugin\'s to reset', async () => {
    world.folders = diskOf().window();
    world.table = diskOf({ version: 1, columns: [{ id: 'region', hidden: true }] }).window();
    mount(ConnectionsList, three(), {}, { columns: fakeColumns({ [SCOPE]: { order: ['name', 'region', 'tags'], hidden: ['region'] } }).host });
    await settle();
    expect(overflow()).toEqual([['Create folder…', null]]);
  });

  it('leaves the home page\'s tables as the mock draws them, whatever is chosen: they have no choice of columns', () => {
    mount(Home, three(), {}, { columns: fakeColumns({ [SCOPE]: { order: ['name', 'tags', 'region'], hidden: ['region'] } }).host });
    expect(headers()).toEqual(DEFAULT);
    expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
  });
});

describe('the choice of columns that table.v1 held before the host kept it', () => {
  const SCOPE = 'page:connections';
  const three = () => ready(connection('alpha', 'connected'), connection('bravo', 'disconnected'), connection('charlie', 'disconnected'));
  const DEFAULT = ['Connection', 'Status', 'Kubernetes', 'Region', 'Actions'];
  const MOVED = ['Connection', 'Status', 'Kubernetes', 'Tags', 'Actions'];
  const CARRIED = { order: ['region', 'tags'], hidden: ['region'] };
  // What the picker kept: the first choice of each column in an entry, what a later build wrote (an entry, a member) and what is no entry at all.
  const stored = { version: 1, columns: [{ id: 'tags', hidden: false }, { id: 'region', hidden: true }, { id: 'later', hidden: false, width: 90 }, 'junk'], kept: true };
  const headers = () => screen.getAllByRole('columnheader').map((head) => head.textContent);
  const trigger = () => screen.getByRole('button', { name: 'Columns' });
  const panel = () => screen.getByRole('dialog', { name: 'Columns' });
  const box = (name: string) => within(panel()).getByRole('checkbox', { name });
  const reset = () => within(panel()).getByRole('button', { name: 'Reset columns' });
  const overflow = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Connections' }), { detail: 1 });
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => [entry.textContent, entry.getAttribute('aria-disabled')]);
  };

  it('carries the choices into the host\'s store and draws them from the first frame the page has them; table.v1 is never written, and what the person changes from then on is the host\'s alone', async () => {
    const disk = diskOf(stored);
    world.table = disk.window();
    const store = fakeColumns();
    mount(ConnectionsList, three(), {}, { columns: store.host });
    expect(screen.getByRole('status', { name: 'Loading Connections' })).toBeInTheDocument();
    expect(screen.queryAllByRole('columnheader')).toEqual([]);
    await settle();
    expect(headers()).toEqual(MOVED);
    // No commit drew the columns the table declares first: the choices were the table's from the first frame that had columns.
    expect(commits.headers.filter((cells) => cells.length > 0).every((cells) => cells.join() === MOVED.join())).toBe(true);
    expect(store.written).toEqual([{ scope: SCOPE, layout: CARRIED }]);
    expect(disk.stored()).toEqual(stored);
    expect(disk.writes()).toBe(0);

    fireEvent.click(trigger());
    fireEvent.click(box('Platform'));
    await settle();
    expect(headers()).toEqual(['Connection', 'Status', 'Kubernetes', 'Platform', 'Tags', 'Actions']);
    expect(store.written).toHaveLength(2);
    expect(disk.writes()).toBe(0);
  });

  it('carries the choices over again after the app was killed inside the host\'s write delay, which kept nothing: the old choices are never lost to a write that did not land', async () => {
    const disk = diskOf(stored);
    world.table = disk.window();
    const store = fakeColumns();
    mount(ConnectionsList, three(), {}, { columns: store.host });
    await settle();
    expect(headers()).toEqual(MOVED);
    expect(store.written).toEqual([{ scope: SCOPE, layout: CARRIED }]);
    // The choice is shown, and the host has not kept it: nothing the page is handed says it has.
    expect(store.saved(SCOPE)).toBeUndefined();
    cleanup();

    const restarted = store.restart();
    world.table = disk.window();
    mount(ConnectionsList, three(), {}, { columns: restarted.host });
    await settle();
    expect(headers()).toEqual(MOVED);
    expect(restarted.written).toEqual([{ scope: SCOPE, layout: CARRIED }]);
    expect(disk.writes()).toBe(0);

    // Once the host has kept the list, another start asks nothing of table.v1 any more.
    restarted.flush();
    cleanup();
    const settled = restarted.restart();
    world.table = disk.window();
    mount(ConnectionsList, three(), {}, { columns: settled.host });
    await settle();
    expect(headers()).toEqual(MOVED);
    expect(settled.written).toEqual([]);
  });

  it('does not bring the old choices back when the person resets the columns, now or in a later window', async () => {
    const disk = diskOf(stored);
    world.table = disk.window();
    const store = fakeColumns();
    mount(ConnectionsList, three(), {}, { columns: store.host });
    await settle();
    store.flush();
    expect(headers()).toEqual(MOVED);

    fireEvent.click(trigger());
    expect(reset()).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(reset());
    expect(headers()).toEqual(DEFAULT);
    expect(reset()).toHaveAttribute('aria-disabled', 'true');
    store.flush();
    cleanup();

    // The window starts again over what the host kept: the reset stays reset, and nothing is carried over.
    const restarted = store.restart();
    world.table = disk.window();
    mount(ConnectionsList, three(), {}, { columns: restarted.host });
    await settle();
    expect(headers()).toEqual(DEFAULT);
    expect(restarted.written).toEqual([]);
    expect(disk.writes()).toBe(0);
  });

  it('writes nothing over a list the host holds already: it draws that one, and table.v1 is left as it was', async () => {
    const disk = diskOf(stored);
    world.table = disk.window();
    const store = fakeColumns({ [SCOPE]: { order: ['status', 'opened'], hidden: ['status'] } });
    mount(ConnectionsList, three(), {}, { columns: store.host });
    await settle();
    expect(headers()).toEqual(['Connection', 'Kubernetes', 'Region', 'Last opened', 'Actions']);
    expect(store.written).toEqual([]);
    expect(disk.stored()).toEqual(stored);
    expect(disk.writes()).toBe(0);
  });

  it('waits for the host to be able to keep a choice before it carries one over, and draws the person\'s choices meanwhile', async () => {
    const disk = diskOf(stored);
    world.table = disk.window();
    const store = fakeColumns({}, 'waiting');
    mount(ConnectionsList, three(), {}, { columns: store.host });
    await settle();
    expect(screen.getByRole('status', { name: 'Loading Connections' })).toBeInTheDocument();
    expect(store.written).toEqual([]);
    act(() => {
      store.answer();
    });
    await settle();
    expect(headers()).toEqual(MOVED);
    expect(store.written).toEqual([{ scope: SCOPE, layout: CARRIED }]);
    expect(disk.writes()).toBe(0);
  });

  it('carries nothing over where the host keeps no choices, and does not wait for table.v1 there: the choices stay where they are for a host that keeps them', async () => {
    const disk = diskOf(stored);
    world.table = disk.window();
    mount(ConnectionsList, three());
    expect(headers()).toEqual(DEFAULT);
    await settle();
    expect(headers()).toEqual(DEFAULT);
    expect(disk.writes()).toBe(0);
  });

  it('has nothing to carry over for a table.v1 that holds no choice of a column the picker offered, and a reset of such a table leaves no list behind', async () => {
    for (const held of [undefined, { version: 1, columns: [{ id: 'later', hidden: true }, 'junk'] }, { version: 1, columns: [{ id: 'name', hidden: true }, { id: 'actions', hidden: true }] }]) {
      const disk = diskOf(held);
      world.table = disk.window();
      const store = fakeColumns({ [SCOPE]: { order: ['name', 'tags'] } });
      mount(ConnectionsList, three(), {}, { columns: store.host });
      await settle();
      expect(headers()).toEqual(['Connection', 'Status', 'Kubernetes', 'Region', 'Tags', 'Actions']);
      expect(store.written).toEqual([]);
      fireEvent.click(trigger());
      fireEvent.click(reset());
      store.flush();
      expect(headers()).toEqual(DEFAULT);
      expect(store.saved(SCOPE)).toBeUndefined();
      expect(disk.writes()).toBe(0);
      cleanup();
    }
  });

  it('neither carries over nor writes a table.v1 that cannot be read, and offers no Reset for it: nothing of the table is stored there any more', async () => {
    world.folders = diskOf().window();
    for (const held of [{ version: 2, columns: [{ id: 'tags', hidden: false }] }, 'garbage', { version: 1, columns: {} }]) {
      const disk = diskOf(held);
      world.table = disk.window();
      const store = fakeColumns();
      mount(ConnectionsList, three(), {}, { columns: store.host });
      await settle();
      expect(headers()).toEqual(DEFAULT);
      expect(store.written).toEqual([]);
      expect(disk.writes()).toBe(0);
      expect(overflow()).toEqual([['Create folder…', null]]);
      cleanup();
    }
  });
});

describe('the import from the previous version', () => {
  const three = () => ready(connection('alpha-aa', 'disconnected', { name: 'alpha' }), connection('bravo-aa', 'connected', { name: 'bravo' }), connection('charlie-aa', 'disconnected', { name: 'charlie' }));
  const own = (id: string, name: string, kubeconfigContext: string) => ({ id, name, data: { context: kubeconfigContext } });
  const overflow = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Kubernetes' }), { detail: 1 });
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => entry.textContent);
  };
  const dialog = (name: string) => screen.getByRole('dialog', { name });
  const review = () => screen.queryByRole('button', { name: 'Review…' });

  it('offers on Home and in the header\'s overflow, and imports the pins: Home draws them first at once, the previous key is not written, and a contributor is given none of it', async () => {
    const [pins, old] = [diskOf({ version: 1, pins: ['bravo-aa'] }), diskOf(['prod-charlie', 'planted-context-5e0b', 'gone'])];
    [world.data, world.folders, world.migration, world.legacy, world.identities, world.recent, world.overrides, world.opened, world.groups, world.sections] = [pins.window(), diskOf().window(), diskOf().window(), old.window(), diskOf().window(), diskOf().window(), diskOf().window(), diskOf().window(), diskOf().window(), diskOf().window()];
    world.listed = [own('alpha-aa', 'alpha', 'prod-alpha'), own('bravo-aa', 'bravo', 'prod-bravo'), own('charlie-aa', 'charlie', 'prod-charlie')];
    const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
    mount(Home, three(), {}, { extensions: { menu } });
    await settle();
    expect(screen.getByText('Import from the previous version')).toBeInTheDocument();
    expect(overflow()).toEqual(['Create folder…', 'Import from the previous version…']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import from the previous version…' }));
    fireEvent.click(within(dialog('Import from the previous version')).getByRole('button', { name: 'Import' }));
    await settle();
    expect([names(), review(), old.writes()]).toEqual([['bravo', 'charlie', 'alpha'], null, 0]);
    openMenu('alpha');
    expect(JSON.stringify(menu.mock.calls.map(([asked, key, items, label]) => [asked, key, items.map((entry) => ('label' in entry ? entry.label : entry.id)), label]))).not.toContain('planted-context-5e0b');
  });

  it('offers "Reset import record…" for a record that cannot be read, makes no offer over it, opens its Reset dialog, and Reset brings the offer back', async () => {
    const record = diskOf({ version: 2 });
    [world.data, world.folders, world.migration, world.legacy, world.identities, world.recent, world.overrides, world.opened, world.groups, world.sections] = [diskOf({ version: 1, pins: [] }).window(), diskOf({ version: 1, folders: [] }).window(), record.window(), diskOf(['prod-alpha']).window(), diskOf().window(), diskOf().window(), diskOf().window(), diskOf().window(), diskOf().window(), diskOf().window()];
    world.listed = [own('alpha-aa', 'alpha', 'prod-alpha')];
    mount(Home, three());
    await settle();
    expect([review(), overflow()]).toEqual([null, ['Create folder…', 'Import from the previous version…', 'Reset import record…']]);
    // The header's item opens a sheet that says the store's sentence of the document that cannot be read; no import is offered over it.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import from the previous version…' }));
    expect(dialog('Import from the previous version')).toHaveTextContent(RECORD_UNREADABLE.newer);
    fireEvent.click(within(dialog('Import from the previous version')).getAllByRole('button', { name: 'Close' }).at(-1) as HTMLElement);
    overflow();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reset import record…' }));
    expect(dialog('Reset import record')).toHaveTextContent('Removes the import record on this computer.');
    fireEvent.click(within(dialog('Reset import record')).getByRole('button', { name: 'Reset import record' }));
    await settle();
    expect([record.stored(), review() !== null]).toEqual([{ version: 1, imported: {} }, true]);
  });
});
