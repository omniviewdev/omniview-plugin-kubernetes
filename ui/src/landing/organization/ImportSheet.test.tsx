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

// The offer and the sheet as a page mounts them, over the host's saved data of the pins, the import's record and the previous version's `cluster_favorites` (a stand-in with the host's own rules, `testing.ts`; every swap is logged by key) and the plugin's own connections.

const world = vi.hoisted(() => ({
  stores: new Map<string, PluginData>(),
  swaps: [] as string[],
  failing: new Set<string>(),
  listed: [] as Array<{ id: string; name: string; data: { context: string } }>,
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
const NOT_READ = { phase: 'error', value: undefined, revision: '' } as const;
const LOADING = { phase: 'loading', value: undefined, revision: '' } as const;

beforeEach(() => {
  world.stores.clear();
  world.swaps.length = 0;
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
      ...(key === held.loading ? { getSnapshot: () => LOADING } : key === held.broken ? { getSnapshot: () => NOT_READ } : {}),
      swap: (revision, value) => {
        world.swaps.push(key);
        return world.failing.has(key) ? Promise.resolve({ kind: 'failed', error: new Error('disk') }) : window.swap(revision, value);
      },
    });
  }

  return disks;
}

function Page({ tell = () => undefined }: { readonly tell?: Parameters<typeof ImportOffer>[0]['tell'] }) {
  const importing = useImport('kubernetes');
  const [reviewing, setReviewing] = useState(false);
  // The button stands for the header's item, which opens the sheet whatever the offer says.
  return importing === undefined ? null : (
    <>
      <ImportOffer importing={importing} onReview={() => { setReviewing(true); }} tell={tell} />
      <button type="button" onClick={() => { setReviewing(true); }}>Open</button>
      {reviewing ? <ImportSheet importing={importing} onClose={() => { setReviewing(false); }} /> : null}
    </>
  );
}

const sheet = () => screen.getByRole('dialog', { name: 'Import from the previous version' });
const list = (name: string) => within(within(sheet()).getByRole('list', { name })).getAllByRole('listitem').map((item) => item.textContent);
const review = () => screen.queryByRole('button', { name: 'Review…' });
const press = async (name: string, scope: HTMLElement | undefined = undefined) => {
  fireEvent.click(within(scope ?? document.body).getByRole('button', { name }));
  await settle();
};
const mount = async (held?: Parameters<typeof host>[0]) => {
  const disks = host(held);
  const page = render(<Page />);
  await settle();
  return { disks, ...page };
};

describe('the offer', () => {
  it('is made only when there is a pin to add, the record can be read and says nothing against it, and the host keeps the saved data and has answered', async () => {
    const record = { version: 1, imported: { connections: { 'prod-use1': ['pin'] } } };
    const cases: ReadonlyArray<readonly [string, Parameters<typeof host>[0], boolean]> = [
      ['a pin to add', { legacy: OLD }, true],
      ['the record holds it', { legacy: ['prod-use1'], record }, false],
      ['pinned already', { legacy: ['prod-use1'], organization: { version: 1, pins: ['use1-aa'] } }, false],
      ['dismissed', { legacy: OLD, record: { version: 1, dismissed: true, imported: {} } }, false],
      ['an import finished', { legacy: OLD, record: { version: 1, at: 1, imported: {} } }, false],
      ['a record of a later version', { legacy: OLD, record: { version: 2 } }, false],
      ['pins of a later version', { legacy: OLD, organization: { version: 2 } }, false],
      ['no context matches', { legacy: ['gone-cluster', 'prod-dup'] }, false],
      ['nothing saved before', {}, false],
      ['not JSON', { broken: LEGACY }, false],
      ['pins that could not be read', { legacy: OLD, broken: ORGANIZATION }, false],
      ['a record that could not be read', { legacy: OLD, broken: RECORD }, false],
      ['not a list', { legacy: { 0: 'prod-use1' } }, false],
      ['a list of what is not text', { legacy: [1, null, ''] }, false],
    ];
    for (const [label, held, offered] of cases) {
      await mount(held);
      expect([label, review() !== null]).toEqual([label, offered]);
      cleanup();
      world.stores.clear();
    }

    // A host that predates the saved data.
    render(<Page />);
    await settle();
    expect(review()).toBeNull();

    // A host that has not answered the read of the pins yet: a pin that is there is not offered meanwhile.
    cleanup();
    await mount({ legacy: ['prod-use1'], organization: { version: 1, pins: ['use1-aa'] }, loading: ORGANIZATION });
    expect(review()).toBeNull();
  });

  it('says counts and no name, previews what will be added and what cannot be and why, and writes nothing until Import: the pins in one union, then the record, never the previous key; a second sheet has nothing to import', async () => {
    const { disks } = await mount({ legacy: OLD });
    expect(screen.getByText('3 pins can be brought here. Nothing in the previous version is changed.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('prod-use1');
    await press('Review…');
    expect(list('Will be added')).toEqual(['prod-use1', 'prod-apse2', 'kind-dev']);
    expect(list('Not found now')).toEqual(['gone-cluster']);
    expect(list('Found in two kubeconfigs')).toEqual(['prod-dup']);
    expect(within(sheet()).getByText(/Tags, folders and saved views are not imported yet/)).toBeInTheDocument();
    expect(world.swaps).toEqual([]);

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

  it('hides for this window with Not now and writes nothing; Do not ask again tells a choice that could not be saved and keeps the offer, and once saved writes `dismissed` and leaves the sheet to be opened', async () => {
    const first = await mount({ legacy: OLD });
    await press('Not now');
    expect([review(), world.swaps]).toEqual([null, []]);
    first.unmount();
    render(<Page />);
    await settle();
    expect(review()).toBeNull();

    cleanup();
    const tell = vi.fn();
    const disks = host({ legacy: OLD });
    world.failing.add(RECORD);
    render(<Page tell={tell} />);
    await settle();
    await press('Do not ask again');
    expect([tell.mock.calls, review() !== null]).toEqual([[[{ tone: 'error', title: 'Your choice was not saved.', text: SENTENCES.unsaved }]], true]);
    world.failing.clear();
    await press('Do not ask again');
    expect([review(), disks[RECORD].stored()]).toEqual([null, { version: 1, dismissed: true, imported: {} }]);
    await press('Open');
    expect(list('Will be added')).toEqual(['prod-use1', 'prod-apse2', 'kind-dev']);
  });

  it('keeps the sheet when a write fails after the pins, says why, and then adds no pin, writes the record and says nothing new was added', async () => {
    await mount({ legacy: ['prod-use1', 'kind-dev'] });
    world.failing.add(RECORD);
    await press('Review…');
    await press('Import', sheet());
    expect(within(sheet()).getByRole('alert')).toHaveTextContent(SENTENCES.unsaved);
    expect(within(sheet()).queryByRole('status')).toBeNull();
    expect([world.swaps, list('Already pinned here')]).toEqual([[ORGANIZATION, RECORD], ['prod-use1', 'kind-dev']]);

    world.failing.clear();
    world.swaps.length = 0;
    await press('Import', sheet());
    expect(world.swaps).toEqual([RECORD]);
    expect(within(sheet()).queryByRole('alert')).toBeNull();
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Nothing new was added.');
  });

  it('says plainly in the sheet that there is nothing to read, and shows no error, for a key that is not stored, is not JSON or is not a list of text', async () => {
    for (const held of [{}, { broken: LEGACY }, { legacy: { 0: 'prod-use1' } }, { legacy: [1, null] }]) {
      await mount(held);
      await press('Open');
      expect(within(sheet()).getByText('The previous version saved no pins here, or they cannot be read.')).toBeInTheDocument();
      expect([screen.queryByRole('alert'), within(sheet()).queryByRole('button', { name: /^Import/ })]).toEqual([null, null]);
      cleanup();
    }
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
      const { disks } = await mount({ legacy: [CONTEXT, 'other-planted-1c5a'] });
      await press('Review…');
      expect(within(sheet()).getByText(NAME)).toBeInTheDocument();
      await press('Import', sheet());
      expect(logged).toEqual([]);
      expect(JSON.stringify(disks[ORGANIZATION].stored())).not.toContain(NAME);
      expect(JSON.stringify(disks[RECORD].stored())).not.toContain(NAME);
      expect(JSON.stringify(disks[RECORD].stored())).toContain(CONTEXT);
      console.error(disks[RECORD].stored());
      expect(logged.join('\n')).toContain(CONTEXT);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});
