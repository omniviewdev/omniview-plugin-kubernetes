import { LinkProvider, MenuHost, type LinkHandler } from '@omniviewdev/kit';
import type { ConnectionsViewV1, ConnectionV1, CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { accessorOf } from '../connectionSettings.testing';

import { ConnectionSettings } from './connection';
import { rowsOf } from './model';
import { diskOf, settle, type Disk } from './organization/testing';
import { connectionOf, hostOf, viewOf } from './testing';

// The page of one connection's settings as the host mounts it: a component given its context, whose `connections` is the window's list and whose route names the connection by `id`. The host's saved data is a stand-in for each of the plugin's documents (`organization/testing.ts`),
// and what the runtime reads of a cluster is a fake of one version.

const world = vi.hoisted(() => ({ stores: {} as Record<string, runtime.PluginData | undefined> }));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    get pluginData() {
      return Object.keys(world.stores).length === 0 ? undefined : ({ key }: { key: string }) => world.stores[key];
    },
    useConnectionMetadata: ({ connectionID }: { connectionID?: string }) => ({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      error: undefined,
      snapshot: { connectionID, generation: 'g1', revision: '1', active: true, refreshing: false, entries: { 'kubernetes.server.version': { state: 'current', value: 'v1.31.4', observedAt: '2026-11-25T11:56:00Z' }, 'kubernetes.distribution': { state: 'current', value: 'kind', observedAt: '2026-11-25T11:56:00Z' }, 'cloud.region': { state: 'current', value: 'eu-west-1', observedAt: '2026-11-25T11:56:00Z' } } },
      refresh: () => Promise.resolve(),
    }),
  };
});

afterEach(() => {
  cleanup();
  world.stores = {};
});

const links: LinkHandler = { hrefOf: (target) => `#/kubernetes/${target.page}`, onOpen: vi.fn() };
const LABELS = { 'kubeconfig.cluster': 'north-cluster', 'kubernetes.server': 'https://10.0.0.1:6443', 'kubeconfig.path': '/home/me/.kube/config', 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' };
const north = (state: Parameters<typeof connectionOf>[1] = 'connected', over: Partial<ConnectionV1> = {}) => connectionOf('north', state, { labels: LABELS, ...over });

/** The page for the connection the route names, over a host that has `rename` when `renames` and gives the page the members it is told to; `draw` draws it again for another route, as the host does when only the parameters change (it keeps the page). */
function mount(view: ConnectionsViewV1, params: Record<string, string> = { id: 'north' }, members: Partial<CustomPageContextV1> = {}, renames = false, credentials = false) {
  const host = hostOf(view, renames, credentials);
  const page = (route: Record<string, string>) => (
    <LinkProvider handler={links}>
      <MenuHost>
        <ConnectionSettings context={{ plugin: 'kubernetes', route: { page: 'connection-settings', connection: undefined, params: route }, connections: host.connections, setParams: vi.fn(), ...members }} />
      </MenuHost>
    </LinkProvider>
  );
  const { rerender } = render(page(params));
  return { ...host, draw: (route: Record<string, string>) => { rerender(page(route)); } };
}

/** The host holds the plugin's documents (`stored`, by key) for this window. */
function holds(stored: Record<string, unknown> = {}): Record<string, Disk> {
  const disks = Object.fromEntries(['organization.v1', 'folders.v1', 'identities.v1'].map((key) => [key, diskOf(stored[key])]));
  world.stores = Object.fromEntries(Object.entries(disks).map(([key, disk]) => [key, disk.window()]));
  return disks;
}

/** The facts of the page, by their labels. */
const facts = () => Object.fromEntries([...document.querySelectorAll('dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent]));
const button = (name: string) => screen.getByRole('button', { name });
const title = () => screen.getByRole('heading', { level: 1 });
const GONE = 'This connection is no longer available';

describe('the settings of one connection', () => {
  it('is drawn for the connection its route names, with the host\'s name and word for it, what the kubeconfig states of it (what it does not state is left out) and what the cluster says; says the platform and the region the row says (the labels the rules read) where the cluster says others; follows a name the host gives it; asks no contributor anything and logs nothing of any of it', () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method));
    const openPage = vi.fn();
    const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
    const host = mount(viewOf(north(), connectionOf('south', 'disconnected')), { id: 'north' }, { openPage, extensions: { menu } });
    expect(title()).toHaveTextContent('Connection settings north');
    expect(screen.getAllByText('Connected').length).toBeGreaterThan(0);
    expect(facts()).toMatchObject({ 'Display name': 'north', Cluster: 'north-cluster', 'API server': 'https://10.0.0.1:6443', Kubeconfig: '/home/me/.kube/config', Kubernetes: 'v1.31.4' });
    expect(facts()).not.toHaveProperty('User');
    // One notion of each: the row's (`rowsOf`), where the cluster's live facts (a kind cluster, another region) say others.
    const said = rowsOf([north()])[0];
    expect(facts()).toMatchObject({ Platform: said?.platform, Region: said?.region });
    expect(facts()).toMatchObject({ Platform: 'EKS', Region: 'us-east-1' });
    // The crumbs name the connection, and the first leads to the plugin's home.
    const crumbs = () => within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getAllByRole('listitem').map((crumb) => crumb.textContent);
    expect(crumbs()).toEqual(['Kubernetes', 'north', 'Connection settings']);
    fireEvent.click(button('Kubernetes'));
    expect(openPage).toHaveBeenCalledExactlyOnceWith({ page: 'landing' });
    fireEvent.click(button('More actions for Connection settings'), { detail: 1 });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    act(() => {
      host.set(viewOf(north('connected', { name: 'North prod' }), connectionOf('south', 'disconnected')));
    });
    expect(title()).toHaveTextContent('Connection settings North prod');
    expect(facts()['Display name']).toBe('North prod');
    expect(crumbs()).toEqual(['Kubernetes', 'North prod', 'Connection settings']);
    // No contributor is asked for a menu on this page, so none is given a fact of it; nothing is logged.
    expect(menu).not.toHaveBeenCalled();
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
  });

  it('draws a long value whole and never cut (the kit wraps it where it must: seen at 1280 on the real host)', () => {
    const ARN = `arn:aws:eks:eu-west-1:412345678901:cluster/${'x'.repeat(250)}`;
    const SERVER = `https://${'h'.repeat(240)}.example.test:6443`;
    const PATH = `/home/${'deep/'.repeat(60)}config`;
    mount(viewOf(connectionOf('north', 'connected', { labels: { 'kubeconfig.cluster': ARN, 'kubeconfig.user': ARN, 'kubernetes.server': SERVER, 'kubeconfig.path': PATH } })));
    expect(facts()).toMatchObject({ Cluster: ARN, User: ARN, 'API server': SERVER, Kubeconfig: PATH });
  });

  it('says the connection is no longer available, with the way back to Connections and to the plugin\'s Settings, for a key the host does not list and for a route that names none: never a crash', () => {
    const settings = { open: vi.fn() };
    for (const params of [{ id: 'gone' }, {}]) {
      mount(viewOf(north()), params, { settings });
      expect(screen.getByText(GONE)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Back to Connections' })).toHaveAttribute('href', '#/kubernetes/connections');
      fireEvent.click(button('Open Kubernetes settings'));
      cleanup();
    }
    expect(settings.open).toHaveBeenCalledTimes(2);
  });

  it('goes to that state when the connection leaves the host\'s list while the page is open, and is not told for a list that is not read yet or could not be read, which cannot say', () => {
    const host = mount(viewOf(north()));
    act(() => {
      host.set(viewOf());
    });
    expect(screen.getByText(GONE)).toBeInTheDocument();

    act(() => {
      host.set({ loaded: false, failed: false, connections: [] });
    });
    expect(screen.getByText('Reading connections…')).toBeInTheDocument();
    expect(screen.getByText('Reading connections…').closest('[data-ov-part="pending"]')).not.toBeNull();
    act(() => {
      host.set({ loaded: true, failed: true, connections: [] });
    });
    fireEvent.click(button('Retry'));
    expect(host.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it('starts a connection that is not connected from the header (Connect, Sign in, Retry, as the table says) and says the host\'s sentence for it, and for one that is connected opens the cluster, checks it (and tells what the host answers), disconnects it and removes it: the host\'s verb for THIS key each time', async () => {
    for (const [state, label] of [['disconnected', 'Connect'], ['unauthorized', 'Sign in'], ['unreachable', 'Retry']] as const) {
      const { connect } = mount(viewOf(north(state, { reason: 'The host says why.' })));
      expect(screen.getByText('The host says why.')).toBeInTheDocument();
      fireEvent.click(button(label));
      expect(connect).toHaveBeenCalledWith('north');
      cleanup();
    }

    const { open, check, disconnect, remove } = mount(viewOf(north()));
    fireEvent.click(button('Open cluster'));
    fireEvent.click(button('Check connection'));
    expect(await screen.findByText('Check passed.')).toBeInTheDocument();
    fireEvent.click(button('Disconnect'));
    fireEvent.click(button('More actions for Connection settings'), { detail: 1 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove connection…' }));
    for (const verb of [open, check, disconnect, remove]) {
      expect(verb).toHaveBeenCalledTimes(1);
      expect(verb.mock.calls[0]?.[0]).toBe('north');
    }
  });

  // The host refused to start the connection on its credential (`credentialRefused`): it says why, as a failure and not a sign-in, and offers the Credentials page where the credential is dealt with, in the notice of the connection and in the answer to a start that failed.
  it('says why the host refused a connection on its credential, offers the Credentials page for it, and never the sign-in: the notice of the connection and the answer to a start that failed both have it', async () => {
    const refused = north('failed', { reason: 'Its credential is not valid for this server.', credentialRefused: true });
    const { connect, openCredentials } = mount(viewOf(refused), { id: 'north' }, {}, false, true);
    expect(screen.getByText('Its credential is not valid for this server.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(within(screen.getByText('Its credential is not valid for this server.').closest('[role]') as HTMLElement).getByRole('button', { name: 'Credentials' }));
    expect(openCredentials).toHaveBeenCalledTimes(1);

    connect.mockResolvedValueOnce({ ok: false, reason: 'Its credential is not valid for this server.' });
    fireEvent.click(button('Retry'));
    expect(await screen.findByText("Couldn't connect north.")).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Credentials' })).toHaveLength(2);
    fireEvent.click(within(screen.getByText("Couldn't connect north.").closest('[role]') as HTMLElement).getByRole('button', { name: 'Credentials' }));
    expect(openCredentials).toHaveBeenCalledTimes(2);
  });

  it('offers no Credentials page for a failure that is no refusal of the credential, or where the host has none', async () => {
    mount(viewOf(north('failed', { reason: 'The connection did not start.' })), { id: 'north' }, {}, false, true);
    expect(screen.queryByRole('button', { name: 'Credentials' })).toBeNull();
    cleanup();
    const { connect } = mount(viewOf(north('failed', { reason: 'Its credential is not valid for this server.', credentialRefused: true })));
    connect.mockResolvedValueOnce({ ok: false, reason: 'Its credential is not valid for this server.' });
    fireEvent.click(button('Retry'));
    expect(await screen.findByText("Couldn't connect north.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Credentials' })).toBeNull();
  });

  it('offers the plugin\'s Settings beside the verbs for a certificate that is not trusted, where the mock sends the person, and for no other state', () => {
    const settings = { open: vi.fn() };
    mount(viewOf(north('unreachable')), { id: 'north' }, { settings });
    expect(screen.queryByRole('button', { name: 'Kubernetes settings' })).toBeNull();
    cleanup();
    mount(viewOf(north('certificate')), { id: 'north' }, { settings });
    fireEvent.click(button('Kubernetes settings'));
    expect(settings.open).toHaveBeenCalledTimes(1);
  });

  it('draws the controls of the organization once the host has answered the first read of what is saved (a pin not read yet is not a connection that is not pinned), and pins and unpins through the switch with the change the menu makes, which the host keeps; where what is saved cannot be read the switch says so and changes nothing', async () => {
    const { 'organization.v1': disk } = holds();
    mount(viewOf(north()));
    expect(screen.queryByRole('switch', { name: 'Pinned' })).toBeNull();
    await settle();
    const pinned = () => screen.getByRole('switch', { name: 'Pinned' });
    fireEvent.click(pinned());
    await settle();
    expect(disk.stored()).toEqual({ version: 1, pins: ['north'] });
    expect(pinned()).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(pinned());
    await settle();
    expect(disk.stored()).toEqual({ version: 1, pins: [] });

    cleanup();
    const later = holds({ 'organization.v1': { version: 2, pins: [] } })['organization.v1'];
    mount(viewOf(north()));
    await settle();
    fireEvent.click(pinned());
    await settle();
    expect(pinned()).toHaveAttribute('aria-disabled', 'true');
    expect(later.writes()).toBe(0);
  });

  it('puts the connection in a folder by hand and takes it out, as the menu\'s Folders do; a folder whose rule puts it in is checked and read-only, with the rule that does', async () => {
    const rule = { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }, { field: 'name', op: 'contains', value: 'north' }] };
    const { 'folders.v1': disk } = holds({ 'folders.v1': { version: 1, folders: [{ id: 'f1', name: 'Platform team', members: [] }, { id: 'f2', name: 'EKS clusters', members: [], rules: rule }] } });
    mount(viewOf(north()));
    await settle();
    expect(screen.getByRole('button', { name: /^Folders/ })).toHaveTextContent('1 of 2');
    const ruled = screen.getByRole('checkbox', { name: 'EKS clusters' });
    expect(ruled).toBeChecked();
    expect(ruled).toHaveAttribute('aria-disabled', 'true');
    expect(ruled).toHaveAccessibleDescription(/Added by a rule: Platform equals EKS and Name contains north/);
    // The line is drawn under the folder's name, not only held in the box's description.
    expect(screen.getAllByText('Added by a rule: Platform equals EKS and Name contains north').some((node) => !node.hasAttribute('hidden'))).toBe(true);
    fireEvent.click(ruled);
    await settle();
    expect(disk.writes()).toBe(0);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Platform team' }));
    await settle();
    expect(disk.stored()).toMatchObject({ folders: [{ id: 'f1', members: ['north'] }, { id: 'f2', members: [] }] });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Platform team' }));
    await settle();
    expect(disk.stored()).toMatchObject({ folders: [{ id: 'f1', members: [] }, { id: 'f2', members: [] }] });
  });

  it('edits the name, tags and environment in the menu\'s own sheet, and what it saves is what the page shows: the tag and the environment in their rows, and the name sent to the host\'s `rename`', async () => {
    const { 'identities.v1': disk } = holds();
    const host = mount(viewOf(north()), { id: 'north' }, {}, true);
    await settle();
    expect(facts().Environment).toBe('—');
    fireEvent.click(button('Edit…'));
    await settle();
    const sheet = screen.getByRole('dialog', { name: 'Name and tags' });
    const tags = within(sheet).getByRole('textbox', { name: 'Tags' });
    fireEvent.change(tags, { target: { value: 'prod' } });
    fireEvent.keyDown(tags, { key: 'Enter' });
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Display name' }), { target: { value: 'North prod' } });
    fireEvent.change(within(sheet).getByRole('combobox', { name: 'Environment' }), { target: { value: 'production' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await settle();
    expect(host.rename).toHaveBeenCalledExactlyOnceWith('north', 'North prod');
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod'], environment: 'production' } } });
    expect(facts().Environment).toBe('Production');
    expect(screen.getByText('prod')).toBeInTheDocument();
  });

  it('draws only the controls the host can back: no Organization card where it keeps no saved data and cannot rename, the name and tags alone where it can only rename, and the tags and note without the name where it cannot rename', async () => {
    mount(viewOf(north()));
    expect(screen.queryByRole('heading', { name: 'Organization' })).toBeNull();
    cleanup();
    mount(viewOf(north()), { id: 'north' }, {}, true);
    expect(screen.getByRole('heading', { name: 'Organization' })).toBeInTheDocument();
    expect(screen.getByText('Name and tags')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Folders/ })).toBeNull();
    cleanup();
    holds();
    mount(viewOf(north()));
    await settle();
    expect(screen.getByText('Tags and note')).toBeInTheDocument();
  });

  it('draws the Node shell card for THIS connection where the host has the accessor, and none where it has not, and starts it over for another connection; what a person types goes to the accessor and to no contributor, no other member of the page and no console', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method));
    const [openPage, open] = [vi.fn(), vi.fn()];
    const menu = vi.fn<NonNullable<CustomPageContextV1['extensions']>['menu']>((_outlet, _key, own) => own);
    const { accessor, read, write } = accessorOf();
    const page = mount(viewOf(north(), connectionOf('south', 'disconnected')), { id: 'north' }, { openPage, extensions: { menu }, settings: { open, connection: accessor } });
    fireEvent.change(await screen.findByRole('textbox', { name: 'Image' }), { target: { value: 'registry.example/team/shell:1' } });
    fireEvent.click(button('Save'));
    await settle();
    expect(read).toHaveBeenCalledWith('north');
    expect(write).toHaveBeenCalledExactlyOnceWith('north', { set: { node_shell_image: 'registry.example/team/shell:1' }, clear: [] });
    fireEvent.click(button('All connections…'));
    expect(open).toHaveBeenCalledTimes(1);
    expect([menu, openPage].flatMap((spy) => spy.mock.calls)).toEqual([]);
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
    fireEvent.change(screen.getByRole('textbox', { name: 'Namespace' }), { target: { value: 'typed-for-north' } });
    page.draw({ id: 'south' });
    await settle();
    expect([read.mock.lastCall, (screen.getByRole('textbox', { name: 'Namespace' }) as HTMLInputElement).value]).toEqual([['south'], '']);
    cleanup();
    mount(viewOf(north()), { id: 'north' }, { settings: { open } });
    await settle();
    expect(screen.queryByRole('heading', { name: 'Node shell' })).toBeNull();
  });
});
