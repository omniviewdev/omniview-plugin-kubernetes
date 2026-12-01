import { inspect } from 'node:util';

import type * as runtime from '@omniviewdev/runtime/ui/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useImport } from './import';
import { ImportOffer, ImportSheet } from './ImportSheet';
import { LIMITS } from './schema';
import { SENTENCES } from './store';
import { diskOf, settle } from './testing';

// The offer and the sheet as a page mounts them, over the host's saved data of the pins, the import's record and the previous version's `cluster_favorites` (a stand-in with the host's own rules, `testing.ts`: every swap is logged by key, every key a page subscribed to, which is
// what makes the host read it, is remembered, and a swap of the previous key throws) and the plugin's own connections.

const world = vi.hoisted(() => ({
  stores: new Map<string, PluginData>(),
  swaps: [] as string[],
  read: new Set<string>(),
  failing: new Set<string>(),
  listed: [] as Array<{ id: string; name: string; data: { context: string } }> | undefined,
}));

vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  pluginData: ({ key }: { key: string }) => world.stores.get(key),
  useConnections: () => ({ connections: { data: world.listed, isPending: false } }),
}));

const context = (id: string, name: string, kubeconfigContext = name) => ({ id, name, data: { context: kubeconfigContext } });
const LISTED = [context('use1-aa', 'prod-use1'), context('apse2-aa', 'prod-apse2'), context('dev-aa', 'kind-dev'), context('dup-a', 'prod-dup'), context('dup-b', 'prod-dup')];
const OLD = ['prod-use1', 'prod-apse2', 'kind-dev', 'gone-cluster', 'prod-dup'];
const ORGANIZATION = 'organization.v1';
const RECORD = 'migration.v1';
const LEGACY = 'cluster_favorites';
const DISMISSED = { version: 1, dismissed: true, imported: {} };
const NOT_READ = { phase: 'error', value: undefined, revision: '' } as const;
const LOADING = { phase: 'loading', value: undefined, revision: '' } as const;

beforeEach(() => {
  world.stores.clear();
  world.swaps.length = 0;
  world.read.clear();
  world.failing.clear();
  world.listed = LISTED;
});

afterEach(cleanup);

/** The host's three keys over disks that hold these values; where one is left out, nothing is stored under it. The key named `loading` has not answered its first read, and the one named `broken` is a file that is not JSON: the host answers its read with an error. */
function host(held: { readonly organization?: unknown; readonly record?: unknown; readonly legacy?: unknown; readonly loading?: string; readonly broken?: string } = {}) {
  const disks = { [ORGANIZATION]: diskOf(held.organization), [RECORD]: diskOf(held.record), [LEGACY]: diskOf(held.legacy) };
  for (const [key, disk] of Object.entries(disks)) {
    const window = disk.window();
    world.stores.set(key, {
      ...window,
      subscribe: (listener) => { world.read.add(key); return window.subscribe(listener); },
      ...(key === held.loading ? { getSnapshot: () => LOADING } : key === held.broken ? { getSnapshot: () => NOT_READ } : {}),
      swap: (revision, value) => {
        world.swaps.push(key);
        if (key === LEGACY) { throw new Error('the previous key is never written'); }
        return world.failing.has(key) ? Promise.resolve({ kind: 'failed', error: new Error('disk') }) : window.swap(revision, value);
      },
    });
  }

  return disks;
}

function Page({ tell = () => undefined }: { readonly tell?: Parameters<typeof ImportOffer>[0]['tell'] }) {
  const [reviewing, setReviewing] = useState(false);
  const importing = useImport('kubernetes', reviewing);
  // The button stands for the header's item, which Home draws only where there is an import to offer, and which opens the sheet whatever the offer says.
  return importing === undefined ? null : (
    <>
      <ImportOffer importing={importing} onReview={() => { setReviewing(true); }} tell={tell} />
      <button type="button" onClick={() => { setReviewing(true); }}>Open</button>
      {reviewing && importing.plan !== undefined ? <ImportSheet importing={importing} plan={importing.plan} onClose={() => { setReviewing(false); }} /> : null}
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

describe('the offer', () => {
  it('is made only when there is a pin to add, and the header\'s item only while the previous key holds ids, the person decided or an import was done: neither where the host keeps no saved data, has not answered, or holds what cannot be read', async () => {
    const record = { version: 1, imported: { connections: { 'prod-use1': ['pin'] } } };
    const cases: ReadonlyArray<readonly [string, Parameters<typeof host>[0], 'offer' | 'item' | 'none']> = [
      ['a pin to add', { legacy: OLD }, 'offer'],
      ['the record holds it', { legacy: ['prod-use1'], record }, 'item'],
      ['pinned already', { legacy: ['prod-use1'], organization: { version: 1, pins: ['use1-aa'] } }, 'item'],
      ['no context matches', { legacy: ['gone-cluster', 'prod-dup'] }, 'item'],
      ['dismissed', { legacy: OLD, record: DISMISSED }, 'item'],
      ['an import finished', { legacy: OLD, record: { version: 1, at: 1, imported: {} } }, 'item'],
      ['a record of a later version', { legacy: OLD, record: { version: 2 } }, 'none'],
      ['pins of a later version', { legacy: OLD, organization: { version: 2 } }, 'none'],
      ['nothing saved before', {}, 'none'],
      ['not JSON', { broken: LEGACY }, 'none'],
      ['a record that could not be read', { legacy: OLD, broken: RECORD }, 'none'],
      ['pins not answered yet', { legacy: OLD, loading: ORGANIZATION }, 'none'],
      ['pins not answered yet, after a decision', { legacy: OLD, record: DISMISSED, loading: ORGANIZATION }, 'none'],
      ['the record not answered yet', { legacy: OLD, loading: RECORD }, 'none'],
      ['the previous key not answered yet', { legacy: OLD, loading: LEGACY }, 'none'],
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

  it('says counts and no name, with two actions, previews what will be added and what cannot be and why, and writes nothing until Import: the pins in one union, then the record, never the previous key; a second sheet has nothing to import', async () => {
    const disks = await mount({ legacy: OLD });
    expect(screen.getByText('3 pins can be brought here. Nothing in the previous version is changed.')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Review…', 'Do not ask again', 'Open']);
    expect(document.body.textContent).not.toContain('prod-use1');
    await press('Review…');
    expect([list('Will be added'), list('Not found now'), list('Found in two kubeconfigs'), world.swaps]).toEqual([['prod-use1', 'prod-apse2', 'kind-dev'], ['gone-cluster'], ['prod-dup'], []]);
    expect(within(sheet()).getByText(/Tags, folders and saved views are not imported yet/)).toBeInTheDocument();

    await press('Import', sheet());
    expect(world.swaps).toEqual([ORGANIZATION, RECORD]);
    expect(disks[ORGANIZATION].stored()).toEqual({ version: 1, pins: ['use1-aa', 'apse2-aa', 'dev-aa'] });
    expect(disks[RECORD].stored()).toEqual({ version: 1, at: expect.any(Number), imported: { connections: { 'prod-use1': ['pin'], 'prod-apse2': ['pin'], 'kind-dev': ['pin'] } } });
    expect(within(sheet()).getByRole('status')).toHaveTextContent('3 pins were added.');
    expect([list('Not found now'), within(sheet()).queryByRole('button', { name: /^Import/ }), review()]).toEqual([['gone-cluster'], null, null]);

    fireEvent.click(within(sheet()).getAllByRole('button', { name: 'Close' }).at(-1) as HTMLElement);
    await press('Open');
    expect(within(sheet()).getByText('Nothing to import.')).toBeInTheDocument();
    expect([world.swaps, disks[LEGACY].writes()]).toEqual([[ORGANIZATION, RECORD], 0]);
  });

  it('tells a choice that could not be saved and keeps the offer; Do not ask again, once saved, writes `dismissed`', async () => {
    const tell = vi.fn();
    const disks = host({ legacy: OLD });
    world.failing.add(RECORD);
    render(<Page tell={tell} />);
    await settle();
    await press('Do not ask again');
    expect([tell.mock.calls, review() !== null]).toEqual([[[{ tone: 'error', title: 'Your choice was not saved.', text: SENTENCES.unsaved }]], true]);
    world.failing.clear();
    await press('Do not ask again');
    expect([review(), disks[RECORD].stored()]).toEqual([null, DISMISSED]);
  });

  it('reads the previous key only until the person has decided: after Do not ask again or an import it is not read, the item stays and the sheet reads it when it is opened; the sheet is not drawn before the key has answered', async () => {
    for (const record of [DISMISSED, { version: 1, at: 1, imported: {} }]) {
      await mount({ legacy: OLD, record });
      expect([world.read.has(LEGACY), item() !== null, review()]).toEqual([false, true, null]);
      await press('Open');
      expect([world.read.has(LEGACY), list('Will be added'), review()]).toEqual([true, ['prod-use1', 'prod-apse2', 'kind-dev'], null]);
      cleanup();
      world.read.clear();
    }

    await mount({ legacy: OLD, record: DISMISSED, loading: LEGACY });
    await press('Open');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the sheet when a write fails after the pins and says why; the next Import writes the record and says nothing new was added', async () => {
    await mount({ legacy: ['prod-use1', 'kind-dev'] });
    world.failing.add(RECORD);
    await press('Review…');
    await press('Import', sheet());
    expect(within(sheet()).getByRole('alert')).toHaveTextContent(SENTENCES.unsaved);
    expect([within(sheet()).queryByRole('status'), world.swaps]).toEqual([null, [ORGANIZATION, RECORD]]);

    world.failing.clear();
    await press('Import', sheet());
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Nothing new was added.');
    expect([within(sheet()).queryByRole('alert'), world.swaps]).toEqual([null, [ORGANIZATION, RECORD, RECORD]]);
  });

  it('leaves out, whole and in order, the pins that do not fit under the limit of pins, and draws at most 100 rows of a list with the count exact', async () => {
    await mount({ legacy: OLD, organization: { version: 1, pins: Array.from({ length: LIMITS.pins - 1 }, (_, at) => `p${String(at)}`) } });
    await press('Open');
    expect([list('Will be added'), list('Left out')]).toEqual([['prod-use1'], ['prod-apse2', 'kind-dev']]);
    cleanup();
    const many = Array.from({ length: 105 }, (_, at) => `ctx-${String(at)}`);
    world.listed = many.map((name, at) => context(`k-${String(at)}`, name));
    await mount({ legacy: many });
    await press('Open');
    expect(list('Will be added')).toHaveLength(100);
    expect([within(sheet()).getByText('and 5 more'), within(sheet()).getByText('105')].map(Boolean)).toEqual([true, true]);
  });

  it('logs nothing, and writes no name the person wrote: the pins hold keys and the record holds old ids', async () => {
    const [NAME, CONTEXT] = ['planted-name-9d2c71', 'planted-context-3b8e04'];
    world.listed = [context('planted-aa', NAME, CONTEXT)];
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' ')); }));
    try {
      const disks = await mount({ legacy: [CONTEXT, 'other-planted-1c5a'] });
      await press('Review…');
      expect(within(sheet()).getByText(NAME)).toBeInTheDocument();
      await press('Import', sheet());
      expect([logged, JSON.stringify(disks[ORGANIZATION].stored()).includes(NAME), JSON.stringify(disks[RECORD].stored()).includes(NAME), JSON.stringify(disks[RECORD].stored()).includes(CONTEXT)]).toEqual([[], false, false, true]);
      console.error(disks[RECORD].stored());
      expect(logged.join('\n')).toContain(CONTEXT);
    } finally {
      spies.forEach((spy) => { spy.mockRestore(); });
    }
  });
});
