import { inspect } from 'node:util';

import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { PluginData } from '@omniviewdev/runtime/ui/v2';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostOf, viewOf } from '../testing';

import { UNREADABLE as FOLDERS_UNREADABLE } from './folders';
import { UNREADABLE as IDENTITIES_UNREADABLE } from './identities';
import { useImport } from './import';
import { ImportOffer, ImportSheet } from './ImportSheet';
import { WHY } from './legacyRules';
import { LIMITS, UNREADABLE } from './schema';
import { SENTENCES } from './store';
import { diskOf, settle } from './testing';

// The offer and the sheet as a page mounts them, over the host's saved data of the pins, the identities, the recent connections, the folders and the import's record, and the previous version's `cluster_favorites`, `cluster_overrides`, `cluster_recent`, `cluster_groups` and `hub_sections` (a stand-in with the host's own rules,
// `testing.ts`: every swap is logged by key, every key a page subscribed to, which is what makes the host read it, is remembered, and a swap of a previous key throws) and the plugin's own connections.

const world = vi.hoisted(() => ({
  stores: new Map<string, PluginData>(),
  swaps: [] as string[],
  read: new Set<string>(),
  failing: new Set<string>(),
  listed: [] as Array<{ id: string; name: string; data: { context: string } }> | undefined,
}));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  pluginData: ({ key }: { key: string }) => world.stores.get(key),
  useConnections: () => ({ connections: { data: world.listed, isPending: false } }),
}));

const context = (id: string, name: string, kubeconfigContext = name) => ({ id, name, data: { context: kubeconfigContext } });
const LISTED = [context('use1-aa', 'prod-use1'), context('apse2-aa', 'prod-apse2'), context('dev-aa', 'kind-dev'), context('dup-a', 'prod-dup'), context('dup-b', 'prod-dup')];
const OLD = ['prod-use1', 'prod-apse2', 'kind-dev', 'gone-cluster', 'prod-dup'];
const OVERRIDES = {
  'prod-use1': { displayName: 'Prod US', tags: ['prod', 'team-a'], description: 'Primary US cluster', avatarColor: '#FF9800', metricConfig: { prometheusPort: 9090 } },
  'kind-dev': { tags: ['dev'], avatarColor: '#E91E63' },
  'prod-apse2': { tags: ['prod'], description: 'a'.repeat(513) },
  'gone-two': { tags: ['x'] },
};
const OPENED = { 'prod-use1': { lastAccessed: Date.now() - 5_000, accessCount: 12 }, 'kind-dev': { lastAccessed: Date.now() - 9_000, accessCount: 1 } };
const HELD = { version: 1, entries: { 'apse2-aa': { tags: ['mine'] } } };
const ORGANIZATION = 'organization.v1';
const RECORD = 'migration.v1';
const IDENTITIES = 'identities.v1';
const RECENT = 'recent.v1';
const FOLDERS = 'folders.v1';
const LEGACY = ['cluster_favorites', 'cluster_overrides', 'cluster_recent', 'cluster_groups', 'hub_sections', 'cluster_saved_lenses'];
const [PINS_OLD, OVERRIDES_OLD, OPENED_OLD, GROUPS_OLD, SECTIONS_OLD, LENSES_OLD] = LEGACY;
const DISMISSED = { version: 1, dismissed: true, imported: {} };
const FULL = { version: 1, entries: Array.from({ length: 100 }, (_, at) => ({ key: `k${String(at)}`, at: at + 1 })) };
const LOADING = { phase: 'loading', value: undefined, revision: '' } as const;
/** Five folders of the previous version (one with rules that come across, one whose rules do not, one named like a folder here, two with a member that is not found or is in two kubeconfigs) and what its Home kept of two of them. */
const GROUPS = [
  { id: 'g-prod', name: 'Production', color: '#2196F3', icon: 'LuShield', connectionIds: ['prod-use1', 'kind-dev'], ruleSet: { logic: 'and', rules: [{ id: 'r1', field: 'tag', operator: 'equals', value: 'prod' }, { id: 'r2', field: 'isConnected', operator: 'equals', value: 'false' }] } },
  { id: 'g-eks', name: 'EKS', connectionIds: [], ruleSet: { logic: 'or', rules: [{ id: 'r3', field: 'provider', operator: 'equals', value: 'eks' }, { id: 'r4', field: 'label:region', operator: 'contains', value: 'eu-' }] } },
  { id: 'g-kind', name: 'kind', connectionIds: ['kind-dev'] },
  { id: 'g-gone', name: 'Gone', connectionIds: ['prod-use1', 'gone-cluster'] },
  { id: 'g-twice', name: 'Twice', connectionIds: ['prod-dup'] },
];
const SECTIONS = [{ type: 'connected', collapsed: false }, { type: 'group:g-eks', collapsed: true }, { type: 'group:g-prod', collapsed: false }];
const MINE = { version: 1, folders: [{ id: 'mine', name: 'Kind', members: ['x'] }] };

beforeEach(() => {
  world.stores.clear();
  world.swaps.length = 0;
  world.read.clear();
  world.failing.clear();
  world.listed = LISTED;
  handle = hostOf(viewOf(), true);
});

afterEach(cleanup);

/** The host's nine keys over disks that hold these values; where one is left out, nothing is stored under it. The key named `loading` has not answered its first read, and the one named `broken` could not be read: the runtime's snapshot is then the phase `error` over what an earlier read gave. */
function host(held: { readonly organization?: unknown; readonly record?: unknown; readonly identities?: unknown; readonly recent?: unknown; readonly folders?: unknown; readonly legacy?: unknown; readonly overrides?: unknown; readonly opened?: unknown; readonly groups?: unknown; readonly sections?: unknown; readonly lenses?: unknown; readonly loading?: string; readonly broken?: string | readonly string[] } = {}) {
  const disks = { [ORGANIZATION]: diskOf(held.organization), [RECORD]: diskOf(held.record), [IDENTITIES]: diskOf(held.identities), [RECENT]: diskOf(held.recent), [FOLDERS]: diskOf(held.folders), [PINS_OLD]: diskOf(held.legacy), [OVERRIDES_OLD]: diskOf(held.overrides), [OPENED_OLD]: diskOf(held.opened), [GROUPS_OLD]: diskOf(held.groups), [SECTIONS_OLD]: diskOf(held.sections), [LENSES_OLD]: diskOf(held.lenses) };
  for (const [key, disk] of Object.entries(disks)) {
    const window = disk.window();
    const stale = { phase: 'error', value: disk.stored(), revision: 'stale' } as const;
    world.stores.set(key, {
      ...window,
      subscribe: (listener) => { world.read.add(key); return window.subscribe(listener); },
      ...(key === held.loading ? { getSnapshot: () => LOADING } : [held.broken].flat().includes(key) ? { getSnapshot: () => stale } : {}),
      swap: (revision, value) => {
        world.swaps.push(key);
        if (LEGACY.includes(key)) { throw new Error('a previous key is never written'); }
        return world.failing.has(key) ? Promise.resolve({ kind: 'failed', error: new Error('disk') }) : window.swap(revision, value);
      },
    });
  }

  return disks;
}

/** The window's handle of the connections, on a host that can rename. */
let handle = hostOf(viewOf(), true);

function Page({ tell = () => undefined }: { readonly tell?: Parameters<typeof ImportOffer>[0]['tell'] }) {
  const [reviewing, setReviewing] = useState(false);
  const importing = useImport('kubernetes', reviewing, handle.connections);
  // The button stands for the header's item, which Home draws only where there is an import to offer, and which opens the sheet whatever the offer says.
  return importing === undefined ? null : (
    <>
      <ImportOffer importing={importing} onReview={() => { setReviewing(true); }} tell={tell} />
      <button type="button" onClick={() => { setReviewing(true); }}>Open</button>
      {reviewing ? <ImportSheet importing={importing} onClose={() => { setReviewing(false); }} /> : null}
    </>
  );
}

const sheet = () => screen.getByRole('dialog', { name: 'Import from the previous version' });
const list = (name: string) => within(within(sheet()).getByRole('list', { name })).getAllByRole('listitem').map((entry) => entry.textContent);
const review = () => screen.queryByRole('button', { name: 'Review…' });
const item = () => screen.queryByRole('button', { name: 'Open' });
const press = async (name: string, scope: HTMLElement | undefined = undefined) => {
  fireEvent.click(within(scope ?? document.body).getByRole('button', { name }));
  await settle();
};
const mount = async (held?: Parameters<typeof host>[0]) => {
  const disks = host(held);
  render(<Page />);
  await settle();
  return disks;
};

describe('the names', () => {
  it('are offered for both contexts of one name, and given through the host on Import', async () => {
    await mount({ overrides: { 'prod-dup': { displayName: 'Production East' } } });
    await press('Review…');
    expect(list('Names')).toEqual(['prod-dupProduction East', 'prod-dupProduction East']);
    expect(within(sheet()).queryByRole('list', { name: 'Not imported' })).toBeNull();
    expect(handle.rename).not.toHaveBeenCalled();

    await press('Import', sheet());
    expect(handle.rename.mock.calls).toEqual([['dup-a', 'Production East'], ['dup-b', 'Production East']]);
    expect(within(sheet()).getByRole('status').textContent).toBe('Imported: 2 names');
  });
});

describe('what one context of two kubeconfigs does not get', () => {
  it('is named by its kind, so that it is not read as the whole cluster beside its imported name', async () => {
    await mount({ legacy: ['prod-dup'], overrides: { 'prod-dup': { displayName: 'Production East', tags: ['prod'] } } });
    await press('Review…');
    expect(list('Not imported')).toEqual(['prod-dupPins, Tags · In two kubeconfigs']);
  });
});

describe('what the previous version kept and this one has no place for', () => {
  it('is listed as not imported: saved lenses by name, and each connection\'s Prometheus and node shell settings', async () => {
    await mount({
      overrides: { 'prod-use1': { displayName: 'Prod US', metricConfig: { prometheusPort: 9090 }, nodeShellConfig: { image: 'busybox' } }, 'kind-dev': { nodeShellConfig: { command: 'sh' } } },
      lenses: [{ id: 'l1', name: 'Broken Pods' }, { id: 'l2' }],
    });
    await press('Review…');
    expect(list('Not imported')).toEqual(['Prod USPrometheus settings', 'Prod USNode shell settings · Set them again in the connection\'s settings', 'kind-devNode shell settings · Set them again in the connection\'s settings', 'Broken PodsSaved lens']);
  });
});

describe('the offer', () => {
  it('is made only when something would be added, and the header\'s item only while a previous key holds something to bring, the person decided, an import was done or a document it writes cannot be read (the sheet says which): neither where the host keeps no saved data or has not answered', async () => {
    const record = { version: 1, imported: { connections: { 'prod-use1': ['pin'] } } };
    const cases: ReadonlyArray<readonly [string, Parameters<typeof host>[0], 'offer' | 'item' | 'none']> = [
      ['a pin to add', { legacy: OLD }, 'offer'],
      ['tags to add', { overrides: OVERRIDES }, 'offer'],
      ['a recent connection to add', { opened: OPENED }, 'offer'],
      ['a full log: what is offered is left out, so nothing is offered', { opened: OPENED, recent: FULL }, 'item'],
      ['the record holds it', { legacy: ['prod-use1'], record }, 'item'],
      ['pinned already', { legacy: ['prod-use1'], organization: { version: 1, pins: ['use1-aa'] } }, 'item'],
      ['no context matches', { legacy: ['gone-cluster', 'prod-dup'] }, 'item'],
      ['an override with nothing to bring: a name that is the context says nothing', { overrides: { 'prod-use1': { displayName: 'prod-use1', avatar: 'x' } } }, 'none'],
      ['a name to give', { overrides: { 'prod-use1': { displayName: 'Prod US' } } }, 'offer'],
      ['dismissed', { legacy: OLD, record: DISMISSED }, 'item'],
      ['an import finished', { legacy: OLD, record: { version: 1, at: 1, imported: {} } }, 'item'],
      ['a record of a later version', { legacy: OLD, record: { version: 2 } }, 'item'],
      ['pins of a later version', { legacy: OLD, organization: { version: 2 } }, 'item'],
      ['tags of a later version', { legacy: OLD, identities: { version: 2 } }, 'item'],
      ['recent connections of a later version', { legacy: OLD, recent: { version: 2 } }, 'item'],
      ['nothing saved before', {}, 'none'],
      ['a previous key that is not JSON: the item is there to say so', { broken: PINS_OLD }, 'item'],
      ['overrides that are not JSON: the pins are still offered', { legacy: OLD, broken: OVERRIDES_OLD }, 'offer'],
      ['a record that could not be read', { legacy: OLD, broken: RECORD }, 'item'],
      ['pins not answered yet', { legacy: OLD, loading: ORGANIZATION }, 'none'],
      ['pins not answered yet, after a decision', { legacy: OLD, record: DISMISSED, loading: ORGANIZATION }, 'none'],
      ['the record not answered yet', { legacy: OLD, loading: RECORD }, 'none'],
      ['the previous key not answered yet', { legacy: OLD, loading: PINS_OLD }, 'none'],
      ['the previous overrides not answered yet', { legacy: OLD, loading: OVERRIDES_OLD }, 'none'],
      ['the tags not answered yet', { legacy: OLD, loading: IDENTITIES }, 'none'],
      ['the recent connections not answered yet', { legacy: OLD, loading: RECENT }, 'none'],
      ['tags that could not be read', { legacy: OLD, broken: IDENTITIES }, 'item'],
      ['recent connections that could not be read', { legacy: OLD, broken: RECENT }, 'item'],
      ['folders to add', { groups: GROUPS }, 'offer'],
      ['a folder named like one here: kept, so nothing is offered', { groups: [GROUPS[2]], folders: MINE }, 'item'],
      ['folders of a later version', { legacy: OLD, folders: { version: 2 } }, 'item'],
      ['folders that could not be read', { legacy: OLD, broken: FOLDERS }, 'item'],
      ['folders not answered yet', { legacy: OLD, loading: FOLDERS }, 'none'],
      ['the previous folders not answered yet', { legacy: OLD, groups: GROUPS, loading: GROUPS_OLD }, 'none'],
      ['the previous cards not answered yet', { legacy: OLD, groups: GROUPS, loading: SECTIONS_OLD }, 'none'],
      ['previous folders that are not JSON: the pins are still offered', { legacy: OLD, broken: GROUPS_OLD }, 'offer'],
      ['previous cards that are not JSON: the folders wait, the pins are still offered', { legacy: OLD, groups: GROUPS, broken: SECTIONS_OLD }, 'offer'],
    ];
    for (const [label, held, shown] of cases) {
      await mount(held);
      expect([label, review() !== null, item() !== null]).toEqual([label, shown === 'offer', shown !== 'none']);
      cleanup();
      world.stores.clear();
    }

    // A host that predates the saved data, and connections that are not listed yet (an empty list would say every id is gone).
    render(<Page />);
    await settle();
    expect([review(), item()]).toEqual([null, null]);
    cleanup();
    world.listed = undefined;
    await mount({ legacy: OLD });
    expect([review(), item()]).toEqual([null, null]);
  });

  it('says counts and no name, with two actions, previews what will be added, kept and left out of each kind and why, and writes nothing until Import: the pins, the identities and the recent connections each in one write, then the record, never a previous key; a second sheet has nothing to import', async () => {
    const disks = await mount({ legacy: OLD, overrides: OVERRIDES, opened: OPENED, identities: HELD });
    expect(screen.getByText('Import from the previous version')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Review…', 'Do not ask again', 'Open']);
    expect(document.body.textContent).not.toContain('prod-use1');
    await press('Review…');
    expect(['Names', 'Pins', 'Tags', 'Notes', 'Colours', 'Recent'].map((kind) => list(kind))).toEqual([
      ['prod-use1Prod US'],
      ['prod-use1', 'prod-apse2', 'kind-dev'],
      ['prod-use1prod, team-a', 'kind-devdev'],
      ['prod-use1Primary US cluster'],
      ['prod-use1Closest: Amber'],
      ['prod-use1', 'kind-dev'],
    ]);
    expect([list('Not imported'), world.swaps]).toEqual([['prod-apse2Tags · Already set', 'prod-apse2Notes · Too long', 'kind-devColours · No match: Pink', 'gone-clusterNot found', 'gone-twoNot found', 'prod-dupPins · In two kubeconfigs', 'Prod USPrometheus settings'], []]);
    expect(sheet().querySelectorAll('p')).toHaveLength(0);

    await press('Import', sheet());
    expect(world.swaps).toEqual([ORGANIZATION, IDENTITIES, RECENT, RECORD]);
    expect(disks[ORGANIZATION].stored()).toEqual({ version: 1, pins: ['use1-aa', 'apse2-aa', 'dev-aa'] });
    expect(disks[IDENTITIES].stored()).toEqual({ version: 1, entries: { 'use1-aa': { tags: ['prod', 'team-a'], note: 'Primary US cluster', color: 'amber' }, 'dev-aa': { tags: ['dev'] }, 'apse2-aa': { tags: ['mine'] } } });
    expect(disks[RECENT].stored()).toEqual({ version: 1, entries: [{ key: 'use1-aa', at: OPENED['prod-use1'].lastAccessed }, { key: 'dev-aa', at: OPENED['kind-dev'].lastAccessed }] });
    expect(disks[RECORD].stored()).toEqual({
      version: 1,
      at: expect.any(Number),
      imported: { connections: { 'prod-use1': ['name', 'pin', 'tags', 'note', 'color', 'recent'], 'prod-apse2': ['pin', 'tags'], 'kind-dev': ['pin', 'tags', 'recent'] } },
    });
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Imported: 1 name, 3 pins, 2 sets of tags, 1 note, 1 colour, and 2 recent connections');
    expect([list('Not imported'), within(sheet()).queryByRole('button', { name: /^Import/ }), review()]).toEqual([['prod-apse2Notes · Too long', 'kind-devColours · No match: Pink', 'gone-clusterNot found', 'gone-twoNot found', 'prod-dupPins · In two kubeconfigs', 'Prod USPrometheus settings'], null, null]);

    fireEvent.click(within(sheet()).getAllByRole('button', { name: 'Close' }).at(-1) as HTMLElement);
    await press('Open');
    expect(within(sheet()).getByText('Nothing to import')).toBeInTheDocument();
    expect([world.swaps, LEGACY.map((key) => disks[key].writes())]).toEqual([[ORGANIZATION, IDENTITIES, RECENT, RECORD], [0, 0, 0, 0, 0, 0]]);
  });

  it('tells a choice that could not be saved and keeps the offer; Do not ask again, once saved, writes `dismissed`', async () => {
    const tell = vi.fn();
    const disks = host({ legacy: OLD });
    world.failing.add(RECORD);
    render(<Page tell={tell} />);
    await settle();
    await press('Do not ask again');
    expect([tell.mock.calls, review() !== null]).toEqual([[[{ tone: 'error', title: SENTENCES.unsaved, text: '' }]], true]);
    world.failing.clear();
    await press('Do not ask again');
    expect([review(), disks[RECORD].stored()]).toEqual([null, DISMISSED]);
  });

  it('reads the previous keys only until the person has decided: after Do not ask again or an import none is read, the item stays and the sheet reads them when it is opened; the sheet is not drawn before every one has answered', async () => {
    const reads = () => LEGACY.map((key) => world.read.has(key));
    for (const record of [DISMISSED, { version: 1, at: 1, imported: {} }]) {
      await mount({ legacy: OLD, overrides: OVERRIDES, opened: OPENED, identities: HELD, record });
      expect([reads(), item() !== null, review()]).toEqual([[false, false, false, false, false, false], true, null]);
      await press('Open');
      expect([reads(), list('Pins'), list('Tags'), list('Recent'), review()]).toEqual([[true, true, true, true, true, true], ['prod-use1', 'prod-apse2', 'kind-dev'], ['prod-use1prod, team-a', 'kind-devdev'], ['prod-use1', 'kind-dev'], null]);
      cleanup();
      world.read.clear();
    }

    for (const loading of [PINS_OLD, OVERRIDES_OLD, OPENED_OLD, GROUPS_OLD, SECTIONS_OLD, LENSES_OLD]) {
      await mount({ legacy: OLD, overrides: OVERRIDES, opened: OPENED, identities: HELD, record: DISMISSED, loading });
      await press('Open');
      expect([loading, screen.queryByRole('dialog')]).toEqual([loading, null]);
      cleanup();
    }
  });

  it('keeps the sheet when a write fails after the pins and says why; the next Import writes the record and says nothing new was added', async () => {
    await mount({ legacy: ['prod-use1', 'kind-dev'] });
    world.failing.add(RECORD);
    await press('Review…');
    await press('Import', sheet());
    expect(within(sheet()).getByRole('alert')).toHaveTextContent(SENTENCES.unsaved);
    // The result is beside the buttons, outside the body that scrolls: it is never scrolled away.
    expect(within(sheet()).getByRole('alert').closest('[data-ov-part="footer"]')).not.toBeNull();
    expect([within(sheet()).queryByRole('status'), world.swaps]).toEqual([null, [ORGANIZATION, RECORD]]);

    world.failing.clear();
    await press('Import', sheet());
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Nothing imported');
    expect(within(sheet()).getByRole('status').closest('[data-ov-part="footer"]')).not.toBeNull();
    expect([within(sheet()).queryByRole('alert'), world.swaps]).toEqual([null, [ORGANIZATION, RECORD, RECORD]]);
  });

  it('keeps the sheet when the identities fail after the pins: it says why, writes nothing past it, and the next Import completes the rest without pinning again', async () => {
    const disks = await mount({ legacy: OLD, overrides: OVERRIDES, opened: OPENED, identities: HELD });
    world.failing.add(IDENTITIES);
    await press('Review…');
    await press('Import', sheet());
    expect(within(sheet()).getByRole('alert')).toHaveTextContent(SENTENCES.unsaved);
    expect([world.swaps, disks[RECORD].writes(), disks[ORGANIZATION].writes()]).toEqual([[ORGANIZATION, IDENTITIES], 0, 1]);

    world.failing.clear();
    await press('Import', sheet());
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Imported: 1 name, 2 sets of tags, 1 note, 1 colour, and 2 recent connections');
    expect([world.swaps, disks[ORGANIZATION].stored()]).toEqual([[ORGANIZATION, IDENTITIES, IDENTITIES, RECENT, RECORD], { version: 1, pins: ['use1-aa', 'apse2-aa', 'dev-aa'] }]);
    expect(Object.keys(disks[RECORD].stored() as object)).toContain('at');
  });

  it('says which previous key could not be read, imports the rest and leaves the record undated so that the offer returns once it can be read, and lists as left out what a full log of recent connections has no place for', async () => {
    const full = { legacy: OLD, overrides: OVERRIDES, opened: OPENED, recent: FULL };
    const disks = await mount({ ...full, broken: OVERRIDES_OLD });
    expect(screen.getByText('Import from the previous version')).toBeInTheDocument();
    await press('Review…');
    expect([within(sheet()).queryByRole('list', { name: 'Tags' }), list('Not imported')]).toEqual([null, ['prod-use1Recent · Log is full', 'kind-devRecent · Log is full', 'gone-clusterNot found', 'prod-dupPins · In two kubeconfigs', 'Tags, notes and coloursCould not be read']]);
    await press('Import', sheet());
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Imported: 3 pins');
    expect([world.swaps, disks[RECORD].stored()]).toEqual([[ORGANIZATION, RECORD], { version: 1, imported: { connections: { 'prod-use1': ['pin'], 'prod-apse2': ['pin'], 'kind-dev': ['pin'] } } }]);
    cleanup();
    await mount({ ...full, record: disks[RECORD].stored(), organization: disks[ORGANIZATION].stored() });
    expect(screen.getByText('Import from the previous version')).toBeInTheDocument();
  });

  it('says what was written and not what the plan said: pins that another window wrote just before Import are not counted', async () => {
    const disks = await mount({ legacy: ['prod-use1', 'kind-dev'] });
    await press('Review…');
    disks[ORGANIZATION].plant({ version: 1, pins: ['use1-aa', 'dev-aa'] });
    await press('Import', sheet());
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Nothing imported');
  });

  it('leaves out, whole and in order, the pins that do not fit under the limit of pins, and draws at most 100 rows of a list with the count exact', async () => {
    await mount({ legacy: OLD, organization: { version: 1, pins: Array.from({ length: LIMITS.pins - 1 }, (_, at) => `p${String(at)}`) } });
    await press('Open');
    expect([list('Pins'), list('Not imported')]).toEqual([['prod-use1'], ['prod-apse2Pins · Over the limit', 'kind-devPins · Over the limit', 'gone-clusterNot found', 'prod-dupPins · In two kubeconfigs']]);
    cleanup();
    const many = Array.from({ length: 105 }, (_, at) => `ctx-${String(at)}`);
    world.listed = many.map((name, at) => context(`k-${String(at)}`, name));
    await mount({ legacy: many });
    await press('Open');
    expect(list('Pins')).toHaveLength(100);
    expect([within(sheet()).getByText('+5'), within(sheet()).getByText('105')].map(Boolean)).toEqual([true, true]);
  });

  it('previews each folder in the old order with its connections and rules, keeps a folder named like one here and leaves out, unrecorded, the ones whose members are not all found now, says why a folder has no rules, and writes the folders after the recent connections and before the record', async () => {
    const disks = await mount({ groups: GROUPS, sections: SECTIONS, folders: MINE });
    expect(screen.getByText('Import from the previous version')).toBeInTheDocument();
    await press('Review…');
    expect([list('Folders'), list('Not imported')]).toEqual([
      ['EKS0 connections', 'Production2 connections, 2 rules'],
      ['kindFolders · Already set', 'GoneFolders · Members not found', 'TwiceFolders · Members in two kubeconfigs', `EKSRules not imported: ${WHY.or}`],
    ]);
    await press('Import', sheet());
    expect(world.swaps).toEqual([FOLDERS, RECORD]);
    expect(disks[FOLDERS].stored()).toEqual({
      version: 1,
      folders: [MINE.folders[0], { id: expect.any(String), name: 'EKS', members: [], collapsed: true }, { id: expect.any(String), name: 'Production', members: ['use1-aa', 'dev-aa'], color: 'blue', icon: 'shield', rules: { mode: 'all', items: [{ field: 'tag', op: 'equals', value: 'prod' }, { field: 'status', op: 'equals', value: 'not connected' }] } }],
    });
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Imported: 2 folders');
    expect(disks[RECORD].stored()).toEqual({ version: 1, at: expect.any(Number), imported: { connections: { 'g-eks': ['folder'], 'g-prod': ['folder'], 'g-kind': ['folder'] } } });
    expect([GROUPS_OLD, SECTIONS_OLD].map((key) => disks[key].writes())).toEqual([0, 0]);
  });

  it('says the store\'s own sentence of the document that cannot be read, in a sheet of its own, and imports nothing: a later version or a read that failed, for each document it writes', async () => {
    const cases: ReadonlyArray<readonly [string, Parameters<typeof host>[0]]> = [
      [UNREADABLE.newer, { legacy: OLD, organization: { version: 2 } }], [IDENTITIES_UNREADABLE.newer, { legacy: OLD, identities: { version: 2 } }], [SENTENCES.unread, { legacy: OLD, broken: RECENT }], [FOLDERS_UNREADABLE.newer, { legacy: OLD, folders: { version: 2 } }], [FOLDERS_UNREADABLE.malformed, { legacy: OLD, folders: { version: 1, folders: 'x' } }], [SENTENCES.unread, { legacy: OLD, broken: RECORD }], [SENTENCES.unread, { legacy: OLD, broken: [RECENT, RECORD] }],
    ];
    for (const [sentence, held] of cases) {
      await mount(held);
      await press('Open');
      expect(within(sheet()).getByText(sentence)).toBeInTheDocument();
      expect([sentence, within(sheet()).queryByRole('button', { name: /^Import/ }), review(), world.swaps]).toEqual([sentence, null, null, []]);
      cleanup();
      world.stores.clear();
    }
  });

  it('says that the folders of the previous version could not be read when either of their two keys cannot, and brings none (one brought without its order or collapse would be recorded as done), while the rest is imported and the record is not dated', async () => {
    for (const broken of [GROUPS_OLD, SECTIONS_OLD]) {
      const disks = await mount({ legacy: OLD, groups: GROUPS, sections: SECTIONS, broken });
      await press('Review…');
      expect([list('Not imported'), within(sheet()).queryByRole('list', { name: 'Folders' })]).toEqual([['gone-clusterNot found', 'prod-dupPins · In two kubeconfigs', 'FoldersCould not be read'], null]);
      await press('Import', sheet());
      expect([broken, world.swaps, Object.keys(disks[RECORD].stored() as object).includes('at')]).toEqual([broken, [ORGANIZATION, RECORD], false]);
      cleanup();
      world.stores.clear();
      world.swaps.length = 0;
    }
  });

  it('logs nothing, and writes nothing the person wrote into the record: the pins hold keys and the record holds old ids, while the tags and the note go to the identities and are on the sheet, in their own window', async () => {
    const [NAME, CONTEXT, TAG, NOTE, FOLDER, RULE] = ['planted-name-9d2c71', 'planted-context-3b8e04', 'planted-tag-5e71d0', 'planted note 8a4f62', 'planted-folder-7c3e19', 'planted-rule-2f60ab'];
    world.listed = [context('planted-aa', NAME, CONTEXT)];
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' ')); }));
    try {
      const groups = [{ id: 'planted-group', name: FOLDER, connectionIds: [CONTEXT], ruleSet: { logic: 'and', rules: [{ field: 'tag', operator: 'equals', value: RULE }] } }];
      const disks = await mount({ legacy: [CONTEXT, 'other-planted-1c5a'], overrides: { [CONTEXT]: { tags: [TAG], description: NOTE } }, groups });
      await press('Review…');
      expect([within(sheet()).getAllByText(NAME).length > 0, sheet().textContent.includes(TAG), sheet().textContent.includes(NOTE), sheet().textContent.includes(FOLDER), sheet().textContent.includes(RULE)]).toEqual([true, true, true, true, false]);
      await press('Import', sheet());
      const [saved, record, filed] = [JSON.stringify(disks[IDENTITIES].stored()), JSON.stringify(disks[RECORD].stored()), JSON.stringify(disks[FOLDERS].stored())];
      expect([logged, JSON.stringify(disks[ORGANIZATION].stored()).includes(NAME), [NAME, TAG, NOTE, FOLDER, RULE].map((text) => record.includes(text)), record.includes(CONTEXT), [TAG, NOTE].map((text) => saved.includes(text)), [FOLDER, RULE].map((text) => filed.includes(text))]).toEqual([[], false, [false, false, false, false, false], true, [true, true], [true, true]]);
      console.error(disks[RECORD].stored());
      expect(logged.join('\n')).toContain(CONTEXT);
    } finally {
      spies.forEach((spy) => { spy.mockRestore(); });
    }
  });
});
