import { inspect } from 'node:util';

import { InspectorPanel, LinkProvider, MenuHost } from '@omniviewdev/kit';
import { connectionActions } from '@omniviewdev/kubernetes-extension-points';
import type * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Activity, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConnectionsViewV1, ConnectionV1, CustomPageContextV1, InspectRecordV1 } from '../contract/v1';

import { Home } from './home';
import { ConnectionsList } from './list';
import { diskOf, settle } from './organization/testing';
import { connectionOf, hostOf, viewOf } from './testing';

// The quick view of a connection as a page gives it to the host (`context.inspector.show`): the record a menu item makes of a row, and how the page keeps it. The window's side is a stand-in that holds the last record and draws it on the kit's own panel, as the host's
// region does: Close drops it and then tells the page, and "More actions" opens the page's own menu by the id and the key the record names.

const world = vi.hoisted(() => ({
  facts: {} as Record<string, Record<string, { state: 'current' | 'stale'; value: string; observedAt: string }>>,
  idle: new Set<string>(),
  stores: {} as Record<string, runtime.PluginData>,
}));

vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    get pluginData() {
      return Object.keys(world.stores).length === 0 ? undefined : ({ key }: { key: string }) => world.stores[key];
    },
    useConnectionMetadata: ({ connectionID }: { connectionID: string | undefined }) => ({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      error: undefined,
      snapshot: connectionID === undefined ? undefined : { connectionID, generation: 'g1', revision: '1', active: !world.idle.has(connectionID), refreshing: false, entries: world.facts[connectionID] ?? {} },
      refresh: () => Promise.resolve(),
    }),
  };
});

// jsdom lays nothing out: a table's scroll region is given the size a window would give it, so that the rows the table draws are the rows in view.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: function get(this: HTMLElement) { return this.getAttribute('role') === 'region' ? 600 : 0; } });
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: function get(this: HTMLElement) { return this.getAttribute('role') === 'region' ? 1117 : 0; } });

const connection = (key: string, state: Parameters<typeof connectionOf>[1], over: Partial<ConnectionV1> = {}, labels: Record<string, string> = {}): ConnectionV1 => connectionOf(key, state, { labels, ...over });
const said = (value: string) => ({ state: 'current' as const, value, observedAt: '2026-11-25T11:56:00Z' });

/** The host keeps `value` under `key` of the plugin's saved data. */
const holds = (key: string, value: unknown) => {
  const disk = diskOf(value);
  world.stores[key] = disk.window();
  return disk;
};

// The window's side of the quick view: the record the page last gave it, and the region that draws it.
const region = { record: null as InspectRecordV1 | null, listeners: new Set<() => void>() };
const put = (record: InspectRecordV1 | null) => {
  region.record = record;
  for (const listener of [...region.listeners]) {
    listener();
  }
};

function Region() {
  const record = useSyncExternalStore((listener) => {
    region.listeners.add(listener);
    return () => {
      region.listeners.delete(listener);
    };
  }, () => region.record);
  return record === null ? null : (
    <InspectorPanel title={record.title} menu={record.menu} onClose={() => {
      put(null);
      record.onClose?.();
    }} />
  );
}

type Params = Readonly<Record<string, string>>;

/** A page as the window mounts it, with `inspector` where the host has one. `hide` and `reveal` are a tab that is left and come back to: the host drops the record of a page that is hidden and never tells the page (`onClose` is the person's). */
function mount(Body: typeof Home | typeof ConnectionsList, view: ConnectionsViewV1, { extensions, quick = true }: { extensions?: CustomPageContextV1['extensions']; quick?: boolean } = {}) {
  const host = hostOf(view);
  const show = vi.fn<NonNullable<CustomPageContextV1['inspector']>['show']>(put);
  const links = { hrefOf: () => '#', onOpen: vi.fn() };
  let route: Params = {};
  let mode: 'visible' | 'hidden' = 'visible';
  const setParams = vi.fn<CustomPageContextV1['setParams']>((next) => {
    route = next;
    draw();
  });
  const tree = () => {
    const context: CustomPageContextV1 = { plugin: 'kubernetes', route: { page: 'landing', connection: undefined, params: route }, connections: host.connections, setParams, inspector: quick ? { show } : undefined, extensions };
    return (
      <LinkProvider handler={links}>
        <MenuHost>
          <Activity mode={mode}>
            <Body context={context} />
          </Activity>
          <Region />
        </MenuHost>
      </LinkProvider>
    );
  };
  const { rerender } = render(tree());
  const draw = () => {
    rerender(tree());
  };
  return {
    ...host,
    show,
    setParams,
    hide: () => {
      mode = 'hidden';
      act(() => {
        put(null);
      });
      draw();
    },
    reveal: () => {
      mode = 'visible';
      draw();
    },
  };
}

const openMenu = (name: string) => {
  fireEvent.click(screen.getAllByRole('button', { name: `More actions for ${name}` })[0] as HTMLElement, { detail: 1 });
  return within(screen.getByRole('menu')).getAllByRole('menuitem');
};
const shapeOfMenu = () => [...screen.getByRole('menu').querySelectorAll('[role="menuitem"], [role="separator"]')].map((entry) => (entry.getAttribute('role') === 'separator' ? '|' : entry.textContent));
const choose = async (name: string, label: string) => {
  fireEvent.click(openMenu(name).find((entry) => entry.textContent === label) as HTMLElement);
  await settle();
};
const quickView = (name: string) => choose(name, 'Quick view');
const tableNames = () => within(screen.getByRole('region', { name: 'Connections' })).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('button')[0]?.textContent);

/** What the host refuses a record for: the bounds a cut would make a wrong fact of (it cuts the rest). The reasons; none for a record it draws. */
const refusals = ({ title, rows = [], notice, primary, menu }: InspectRecordV1): string[] => [
  ...(title.trim() === '' ? ['title'] : []),
  ...(rows.length > 24 ? ['rows'] : []),
  ...rows.flatMap(({ label, value, copy }) => [
    ...(label.trim() === '' ? ['label'] : []),
    ...(typeof value !== 'string' && value.length > 16 ? [`items of ${label}`] : []),
    ...(copy === true && typeof value === 'string' && value.length > 512 ? [`copy of ${label}`] : []),
  ]),
  ...(notice?.message.trim() === '' || primary?.disabled === '' || primary?.label.trim() === '' ? ['empty'] : []),
  ...(menu !== undefined && (menu.id.length > 64 || menu.key.length === 0 || menu.key.length > 256) ? ['menu'] : []),
];

const last = (show: { readonly mock: { readonly lastCall: readonly [InspectRecordV1 | null] | undefined } }) => show.mock.lastCall?.[0] ?? null;

beforeEach(() => {
  world.facts = {};
  world.idle = new Set<string>();
  world.stores = {};
  region.record = null;
});

afterEach(cleanup);

describe('the quick view of a connection', () => {
  const ready = viewOf;

  it('is the first item of the menu of a row and of a card, on Home and on the page of all the connections, and a host with no inspector has no such item', async () => {
    const view = ready(connection('north', 'connected'), connection('south', 'disconnected'));
    mount(Home, view);
    expect(openMenu('north')[0]?.textContent).toBe('Quick view');
    expect(shapeOfMenu()).toEqual(['Quick view', 'Open', 'Open in new tab', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    cleanup();
    mount(ConnectionsList, view);
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(openMenu('south')[0]?.textContent).toBe('Quick view');
    cleanup();

    const { show } = mount(ConnectionsList, view, { quick: false });
    openMenu('north');
    expect(shapeOfMenu()).not.toContain('Quick view');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(show).not.toHaveBeenCalled();
    expect(tableNames()).toEqual(['north', 'south']);
  });

  it('says what the landing knows of the connection in the mock\'s order: its state with the sentence, the facts its row says, what the person wrote of it, its ID, and the first action of its row', async () => {
    holds('organization.v1', { version: 1, pins: ['north'] });
    holds('identities.v1', { version: 1, entries: { north: { tags: ['prod', 'payments'], note: 'Owned by the platform team.' } } });
    holds('folders.v1', { version: 1, folders: [{ id: 'f1', name: 'Fleet', members: ['north'] }, { id: 'f2', name: 'EKS clusters', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } }, { id: 'f3', name: 'Elsewhere', members: ['south'] }] });
    holds('recent.v1', { version: 1, entries: [{ key: 'north', at: Date.UTC(2026, 10, 17, 2, 8, 30) }] });
    world.facts.north = { 'kubernetes.server.version': said('v1.35.0') };
    world.facts.idle = { 'kubernetes.server.version': said('v1.34.1') };
    world.idle.add('idle');
    const { show, open } = mount(Home, ready(connection('north', 'connected', { description: 'EKS · us-east-1 · 111122223333' }, { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }), connection('south', 'unreachable', { reason: 'The server did not answer.' }), connection('idle', 'disconnected')));
    await settle();
    await quickView('north');
    expect(last(show)).toEqual({
      title: 'north',
      icon: 'server',
      meta: 'EKS · us-east-1 · 111122223333',
      status: { label: 'Connected', role: 'healthy' },
      rows: [
        { label: 'Platform', value: 'EKS' },
        { label: 'Kubernetes', value: 'v1.35.0' },
        { label: 'Region', value: 'us-east-1' },
        { label: 'Last opened', value: '2026-11-17 02:08 UTC' },
        { label: 'Pinned', value: 'Yes' },
        { label: 'Folders', value: 'Fleet, EKS clusters (by rule)' },
        { label: 'Tags', value: ['prod', 'payments'] },
        { label: 'Note', value: 'Owned by the platform team.' },
        { label: 'Connection ID', value: 'north', mono: true, copy: true },
      ],
      primary: { label: 'Open', onSelect: expect.any(Function), busy: false },
      menu: { id: expect.any(String), key: 'north' },
      onClose: expect.any(Function),
    });
    // The first action is the row's: the same words, and pressing it opens the connection by its key.
    expect(within(screen.getAllByRole('row')[1] as HTMLElement).getByRole('button', { name: 'Open' })).toBeInTheDocument();
    act(() => { last(show)?.primary?.onSelect(); });
    expect(open).toHaveBeenCalledWith('north', undefined);

    // A start that failed is told in the host's sentence, in the tone of its role, and a fact that is not known is left to the panel's dash: nothing of the organization is there where the host keeps none for it.
    await quickView('south');
    expect(last(show)).toMatchObject({
      title: 'south',
      status: { label: 'Not responding', role: 'error' },
      notice: { tone: 'error', message: 'The server did not answer.' },
      primary: { label: 'Retry', busy: false },
      rows: [{ label: 'Platform', value: '' }, { label: 'Kubernetes', value: '' }, { label: 'Region', value: '' }, { label: 'Folders', value: 'Elsewhere' }, { label: 'Connection ID', value: 'south', mono: true, copy: true }],
    });
    // The last known value is said as such, as its row draws it muted.
    await quickView('idle');
    expect(last(show)?.rows?.[1]).toEqual({ label: 'Kubernetes', value: 'v1.34.1 (last known)' });
    expect(document.querySelector('[data-last-known]')).toHaveTextContent('v1.34.1');
  });

  it('says when the host is working on the connection, and the first action waits as the row\'s does', async () => {
    const { show } = mount(Home, ready(connection('north', 'connected', { busy: 'checking' }), connection('sign', 'unauthorized', { reason: 'The connection needs you to sign in.' })));
    await quickView('north');
    expect(last(show)).toMatchObject({ status: { label: 'Checking…', role: 'progress' }, primary: { label: 'Open', busy: true, disabled: 'A check is under way. Try again when it has finished.' } });
    // Where the host keeps nothing of the person's, the record holds only what the cluster and the host say.
    expect(last(show)?.rows?.map(({ label }) => label)).toEqual(['Platform', 'Kubernetes', 'Region', 'Connection ID']);
    await quickView('sign');
    expect(last(show)).toMatchObject({ primary: { label: 'Sign in' }, notice: { tone: 'warning', message: 'The connection needs you to sign in.' } });
  });

  it('never gives the host a record it refuses for what a person wrote or a kubeconfig said: forty folders, forty long tags, a note of 5,000 characters, a name of 400 and a time no calendar has', async () => {
    const folders = Array.from({ length: 40 }, (_, at) => ({ id: `f${String(at)}`, name: `Folder ${String(at)} ${'x'.repeat(30)}`, members: ['north'] }));
    holds('folders.v1', { version: 1, folders });
    holds('identities.v1', { version: 1, entries: { north: { tags: Array.from({ length: 40 }, (_, at) => `tag-${String(at)}-${'y'.repeat(100)}`), note: 'n'.repeat(5_000) } } });
    holds('recent.v1', { version: 1, entries: [{ key: 'north', at: 1e300 }] });
    const { show } = mount(Home, ready(connection('north', 'unreachable', { name: 'a'.repeat(400), description: 'd'.repeat(600), reason: 'r'.repeat(2_000) }), connection('south', 'unreachable', { reason: '   ' })));
    await settle();
    await quickView('a'.repeat(400));
    const record = last(show);
    expect(record).not.toBeNull();
    expect(refusals(record as InspectRecordV1)).toEqual([]);
    expect(record?.rows?.map(({ label }) => label)).toEqual(['Platform', 'Kubernetes', 'Region', 'Folders', 'Tags', 'Note', 'Connection ID']);
    expect(record?.rows?.find((row) => row.label === 'Tags')?.value).toHaveLength(16);
    // A reason that says nothing is no notice, which the host would refuse.
    await quickView('south');
    expect(last(show)).toMatchObject({ title: 'south', notice: undefined });
    expect(refusals(last(show) as InspectRecordV1)).toEqual([]);
    // What the host cuts for display is given whole: a note of 500 characters is as the person wrote it.
    cleanup();
    holds('identities.v1', { version: 1, entries: { north: { note: 'z'.repeat(500) } } });
    const again = mount(Home, ready(connection('north', 'connected')));
    await settle();
    await quickView('north');
    expect(last(again.show)?.rows?.find((row) => row.label === 'Note')?.value).toBe('z'.repeat(500));
  });

  it('follows the connection: its state, its name, its tags and its folders show at once in the one record on screen, and what happens to another connection does not change it', async () => {
    const tags = holds('identities.v1', { version: 1, entries: { north: { tags: ['prod'] } } });
    const filed = holds('folders.v1', { version: 1, folders: [{ id: 'f1', name: 'Fleet', members: [] }] });
    const { show, set } = mount(ConnectionsList, ready(connection('north', 'disconnected'), connection('south', 'disconnected')));
    await settle();
    await quickView('north');
    expect(last(show)).toMatchObject({ title: 'north', status: { label: 'Disconnected' }, primary: { label: 'Open' } });

    act(() => { set(ready(connection('north', 'unauthorized', { reason: 'The connection needs you to sign in.' }), connection('south', 'disconnected'))); });
    expect(last(show)).toMatchObject({ status: { label: 'Needs sign-in', role: 'attention' }, notice: { message: 'The connection needs you to sign in.' }, primary: { label: 'Sign in' } });
    act(() => { set(ready(connection('north', 'connected', { name: 'north-prod' }), connection('south', 'disconnected'))); });
    expect(last(show)).toMatchObject({ title: 'north-prod', status: { label: 'Connected' }, notice: undefined, menu: { key: 'north' } });
    expect(last(show)?.rows).toContainEqual({ label: 'Connection ID', value: 'north', mono: true, copy: true });
    act(() => { tags.plant({ version: 1, entries: { north: { tags: ['edge', 'prod'] } } }); });
    await settle();
    expect(last(show)?.rows).toContainEqual({ label: 'Tags', value: ['edge', 'prod'] });
    act(() => { filed.plant({ version: 1, folders: [{ id: 'f1', name: 'Fleet', members: ['north'] }] }); });
    await settle();
    expect(last(show)?.rows).toContainEqual({ label: 'Folders', value: 'Fleet' });
    act(() => { filed.plant({ version: 1, folders: [{ id: 'f1', name: 'Fleet team', members: ['north'] }] }); });
    await settle();
    expect(last(show)?.rows).toContainEqual({ label: 'Folders', value: 'Fleet team' });

    const before = JSON.stringify(last(show));
    act(() => { set(ready(connection('north', 'connected', { name: 'north-prod' }), connection('south', 'connected'))); });
    expect(JSON.stringify(last(show))).toBe(before);
    expect(screen.getByRole('button', { name: 'More actions' })).toBeInTheDocument();
  });

  it('shows the connection of the item the person last chose, one at a time, and closes when its connection is gone, and stays closed when it is back', async () => {
    const { show, set } = mount(Home, ready(connection('north', 'connected'), connection('south', 'disconnected')));
    await quickView('north');
    await quickView('south');
    expect(last(show)).toMatchObject({ title: 'south', menu: { key: 'south' } });
    expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(1);

    act(() => { set(ready(connection('north', 'connected'))); });
    expect(last(show)).toBeNull();
    expect(region.record).toBeNull();
    act(() => { set(ready(connection('north', 'connected'), connection('south', 'disconnected'))); });
    expect(last(show)).toBeNull();
  });

  it('keeps it when the page\'s place changes and the connection is still listed, even where the place leaves its row out, and its More actions asks contributors with the facts its row would have said', async () => {
    world.facts.north = { 'kubernetes.server.version': said('v1.35.0') };
    const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
    const { show, setParams } = mount(ConnectionsList, ready(connection('north', 'connected', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1' }), connection('south', 'disconnected')), { extensions: { menu } });
    await quickView('north');
    const shown = show.mock.calls.length;
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connections' }), { target: { value: 'sou' } });
    expect(setParams).toHaveBeenCalled();
    expect(tableNames()).toEqual(['south']);
    expect(show.mock.calls.slice(shown).every(([record]) => record?.title === 'north')).toBe(true);
    expect(region.record).toMatchObject({ title: 'north' });
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }), { detail: 1 });
    expect(Object.keys(menu.mock.lastCall?.[0].context ?? {}).sort()).toEqual(['clusterCapabilities', 'kubernetesVersion', 'provider', 'region', 'state']);
  });

  it('is the person\'s to close: Close drops it and tells the page, which then shows nothing and no change brings it back; a drop the host makes with the page (a tab left) never tells the page, which shows it again when it is back', async () => {
    const { show, set, hide, reveal } = mount(Home, ready(connection('north', 'connected'), connection('south', 'disconnected')));
    await quickView('north');
    hide();
    expect(region.record).toBeNull();
    reveal();
    expect(region.record).toMatchObject({ title: 'north' });
    expect(last(show)).toMatchObject({ title: 'north' });

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(region.record).toBeNull();
    expect(last(show)).toBeNull();
    act(() => { set(ready(connection('north', 'unreachable', { reason: 'The server did not answer.' }), connection('south', 'disconnected'))); });
    expect(region.record).toBeNull();
    hide();
    reveal();
    expect(region.record).toBeNull();
    await quickView('south');
    expect(region.record).toMatchObject({ title: 'south' });
  });

  it('offers More actions the page\'s own menu for that connection: the same items as the row\'s, the Folders submenu among them', async () => {
    holds('organization.v1', { version: 1, pins: [] });
    holds('folders.v1', { version: 1, folders: [{ id: 'f1', name: 'Fleet', members: [] }] });
    holds('identities.v1', { version: 1, entries: {} });
    mount(Home, ready(connection('north', 'connected'), connection('south', 'disconnected')));
    await settle();
    await quickView('north');
    openMenu('north');
    const rowMenu = shapeOfMenu();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(rowMenu).toEqual(['Quick view', 'Open', 'Open in new tab', '|', 'Pin', 'Folders', 'Edit tags…', '|', 'Connect', 'Check connection', 'Disconnect…', '|', 'Copy name', '|', 'Remove connection…']);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }), { detail: 1 });
    expect(shapeOfMenu()).toEqual(rowMenu);
    // A change made from it, the pin, shows in the record.
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Pin' }));
    await settle();
    expect(region.record?.rows).toContainEqual({ label: 'Pinned', value: 'Yes' });
  });

  it('gives nobody else any of it: through the item, the record, its menu, a change and the close, the console stays silent and a contributor is asked with the five keys of the point and nothing the person wrote', async () => {
    const TAG = 'planted-tag-7f3a91';
    const NOTE = 'planted note c4d210 with words';
    const FOLDER = 'planted-folder-5be2c8';
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' ')); }));
    try {
      holds('organization.v1', { version: 1, pins: ['north'] });
      holds('identities.v1', { version: 1, entries: { north: { tags: [TAG], note: NOTE } } });
      holds('folders.v1', { version: 1, folders: [{ id: 'f1', name: FOLDER, members: ['north'] }] });
      holds('recent.v1', { version: 1, entries: [{ key: 'north', at: 1_735_000_123_456 }] });
      world.facts.north = { 'kubernetes.server.version': said('v1.35.0'), 'kubernetes.capabilities': said('argo') };
      const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
      const { set } = mount(Home, ready(connection('north', 'connected', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1' }), connection('south', 'disconnected')), { extensions: { menu } });
      await settle();
      await quickView('north');
      expect(JSON.stringify(region.record)).toContain(TAG);
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }), { detail: 1 });
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      act(() => { set(ready(connection('north', 'unreachable', {}, { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1' }), connection('south', 'disconnected'))); });
      await quickView('south');
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));

      const FIVE = ['clusterCapabilities', 'kubernetesVersion', 'provider', 'region', 'state'];
      expect(Object.keys(connectionActions.protocol.fields).sort()).toEqual(FIVE);
      expect(menu.mock.calls.length).toBeGreaterThan(2);
      // A connection says the facts it has of the five, never others: the first two asks are of the connection that has every fact.
      for (const [at, [outlet]] of menu.mock.calls.entries()) {
        const keys = Object.keys(outlet.context).sort();
        expect(at < 2 ? keys : keys.filter((key) => FIVE.includes(key))).toEqual(at < 2 ? FIVE : keys);
      }

      const handed = JSON.stringify(menu.mock.calls.map(([asked, key, own, label]) => [asked, key, own.map((entry) => ('label' in entry ? entry.label : entry.id)), label]));
      for (const planted of [TAG, 'c4d210', 'planted note', FOLDER, '1735000123456']) {
        expect(handed).not.toContain(planted);
      }

      expect(logged).toEqual([]);
      console.error({ held: TAG });
      expect(logged.join('\n')).toContain(TAG);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});
