import { jsonToValue, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useAnswer, useCatalog, useCharts } from './ask';
import { useBeside } from './beside';
import { contentsOf, plainContents } from './model';
import type { Picked } from './picks';

// Whose answer a page about a chart has on screen while a person goes from one cluster to another.

type Request = { readonly route: { readonly connection: string }; readonly action: string; readonly input: never };
const host = vi.hoisted(() => ({ lost: new Set<string>(), targets: {} as Record<string, unknown>, kube: {} as Record<string, string | undefined>, silent: false, newest: '1.0.0', readless: false, few: false, many: '', split: false, fits: 'yes', renders: 'yes' as 'yes' | 'never' | 'no', type: 'library', digest: 'a', late: new Set<string>() }));
const pending = vi.hoisted(() => ({}));
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useResolvedResourceTarget: ({ route: { connection } }: { readonly route: { readonly connection: string } }) => host.late.has(connection) ? pending : host.targets[`${connection} ${host.lost.has(connection)}`] ??= host.lost.has(connection) ? { error: new Error('lost') } : { data: { target: { route: { connection }, provider: 'kubernetes', authority: 'a', type: 'helm:charts', scope: [] } } },
  callAction: async ({ request: { route, action, input }, signal }: { readonly request: Request; readonly signal: AbortSignal }) => {
    if (host.silent || (host.readless && action === 'helm.charts.read')) throw Object.assign(new Error('silent'), { code: 'UNAVAILABLE' });
    if (action === 'helm.charts.render') {
      if (host.renders === 'never') return new Promise((_, end) => { signal.addEventListener('abort', () => { end(new Error('stopped')); }); });
      if (host.renders === 'no') throw new Error('not rendered');
      return jsonToValue({ state: 'needsValues', kube: '', needs: ['a'], where: '' });
    }
    const { kubeVersion = 'none' } = valueToJSON(input) as { readonly kubeVersion?: string };
    if (action === 'helm.charts.search' && host.many) {
      const { offset } = valueToJSON(input) as { readonly offset: number };
      return jsonToValue({ charts: Array.from({ length: 10 }, (_, at) => ({ source: 'repo:lab', name: `c-${offset + at}`, version: host.many, appVersion: '', description: '', type: 'application', deprecated: false, created: '', versions: 1, installed: 1, update: true })), matched: 40, total: 40, snapshot: host.many, installs: 'known', sources: [], ...(offset < 30 ? { next: offset + 10 } : {}) });
    }
    if (action === 'helm.charts.search') return jsonToValue({ charts: host.few ? [] : [{ source: 'repo:lab', name: 'web', version: '1.0.0', appVersion: '', description: '', type: 'application', deprecated: false, created: '', versions: 1, installed: 1, update: true }], matched: 1, total: 1, snapshot: 's', installs: 'known', sources: [], ...(host.few ? { next: 1 } : {}) });
    return jsonToValue(action === 'helm.charts.versions' ? { state: 'ready', mark: 'm', total: 1, installs: 'known', releases: [], versions: host.split ? ['2.0.0', '1.0.0'].map((version, at) => ({ version, appVersion: '', created: '', deprecated: false, kubeVersion: '', fits: kubeVersion === 'none' ? 'unknown' : at ? 'yes' : 'no', installed: 0 })) : [{ version: host.newest, appVersion: '', created: '', deprecated: false, kubeVersion: '', fits: host.fits, installed: 0 }] } : { name: 'web', version: '1.0.0', type: host.type, licence: { text: kubeVersion }, fits: 'yes', trust: { digest: `sha256:${host.digest}`, stated: 'matches', provenance: 'unsigned' }, files: [], of: `${route.connection || 'plugin'} ${kubeVersion}` });
  },
}));
vi.mock('../host', async original => ({ ...await original<typeof import('../host')>(), useServerVersion: (_: string, connection?: string) => connection && host.kube[connection] }));
afterEach(() => { cleanup(); Object.assign(host, { lost: new Set(), late: new Set(), kube: {}, silent: false, many: '', split: false, fits: 'yes', newest: '1.0.0', readless: false, few: false, renders: 'yes', type: 'library', digest: 'a' }); });

const settle = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); });
const input = { source: 'repo:lab', name: 'web', version: '1.0.0' }, read = (body: unknown) => (body as { readonly of: string }).of, picks: readonly Picked[] = [{ source: 'repo:lab', name: 'web', version: '1.0.0' }], allowed = [true];

it.each([[[]], [['a']], [['a', 'b']]] as const)('never leaves what was said for one cluster under another, where these do not resolve: %s', async lost => {
  host.kube = { a: 'v1.20.0', b: 'v1.35.0' };
  host.lost = new Set<string>(lost);
  const { result, rerender } = renderHook(({ id }) => { const charts = useCharts('kubernetes', { id, pending: false }); return { answer: useAnswer('kubernetes', charts, 'helm.charts.read', input, read).answer, beside: Object.values(useBeside('kubernetes', charts, picks, allowed).held) }; }, { initialProps: { id: 'a' } });
  await settle();
  expect(result.current.answer).toMatchObject({ state: 'ready', value: `${lost.length ? 'plugin' : 'a'} v1.20.0` });
  expect(result.current.beside[0]?.contents).toBeDefined();
  host.silent = true;
  // Who is asked for the other cluster is not known at once.
  host.late = new Set(['b']);
  rerender({ id: 'b' });
  const nothingOfBefore = () => { expect(result.current.answer?.state).toBe('reading'); expect(result.current.beside[0]?.contents).toBeUndefined(); };
  nothingOfBefore();
  await settle();
  nothingOfBefore();
  host.late = new Set();
  rerender({ id: 'b' });
  nothingOfBefore();
  await settle();
  expect(result.current.answer?.state).toBe('failed');
  expect(result.current.beside[0]?.contents).toBeUndefined();
});
it('leaves what was said of no cluster when one is chosen, and what was said for one while it comes to resolve', async () => {
  const { result, rerender } = renderHook(({ id }: { readonly id: string | undefined }) => { const charts = useCharts('kubernetes', { id, pending: false }); return { answer: useAnswer('kubernetes', charts, 'helm.charts.read', input, read).answer, beside: Object.values(useBeside('kubernetes', charts, picks, allowed).held) }; }, { initialProps: { id: undefined as string | undefined } });
  await settle();
  host.lost = new Set(['a']);
  for (const kube of [undefined, 'v1.35.0']) {
    host.kube = { a: kube };
    host.silent = true;
    rerender({ id: 'a' });
    await settle();
    expect(result.current.answer).toMatchObject({ state: 'ready', value: 'plugin none' });
    expect(result.current.beside[0]?.contents).toBeDefined();
  }
});

it('shows no contents of a version that is not the one it names', async () => {
  const newest: readonly Picked[] = [{ source: 'repo:lab', name: 'web' }];
  const { result, rerender } = renderHook(({ id }: { readonly id: string | undefined }) => Object.values(useBeside('kubernetes', useCharts('kubernetes', { id, pending: false }), newest, allowed).held), { initialProps: { id: undefined as string | undefined } });
  await settle();
  expect(result.current[0]).toMatchObject({ version: '1.0.0', contents: { name: 'web' } });
  Object.assign(host, { newest: '2.0.0', readless: true });
  rerender({ id: 'a' });
  await settle();
  expect(result.current[0]).toMatchObject({ version: '2.0.0', refused: { code: expect.any(String) as string } });
  expect(result.current[0]?.contents).toBeUndefined();
});

it('keeps with nothing of the cluster of before where the new one gives a part', async () => {
  host.kube = { a: 'v1.20.0', b: 'v1.35.0' };
  const { result, rerender } = renderHook(({ id }) => Object.values(useBeside('kubernetes', useCharts('kubernetes', { id, pending: false }), picks, allowed).held), { initialProps: { id: 'a' } });
  await settle();
  expect(result.current[0]?.contents).toBeDefined();
  host.readless = true;
  rerender({ id: 'b' });
  await settle();
  expect(result.current[0]).toMatchObject({ version: '1.0.0', refused: { code: expect.any(String) as string } });
  expect(result.current[0]?.contents).toBeUndefined();
});
it('marks no chart in the catalog as installed in a cluster that did not say so', async () => {
  const query = { query: '', sources: [], sort: 'name', deprecated: 'last', installed: false, updates: false };
  const { result, rerender } = renderHook(({ id }) => useCatalog('kubernetes', useCharts('kubernetes', { id, pending: false }), query, 100), { initialProps: { id: 'a' } });
  await settle();
  expect(result.current.charts).toMatchObject([{ name: 'web', installed: 1 }]);
  host.silent = true;
  rerender({ id: 'b' });
  expect(result.current.charts).toEqual([]);
  await settle();
  expect(result.current).toMatchObject({ charts: [], page: undefined, refused: { code: expect.any(String) as string } });
  Object.assign(host, { silent: false, few: false });
  rerender({ id: 'a' });
  act(() => { result.current.again(); });
  await settle();
  expect(result.current.charts).toHaveLength(1);
  // The first page of the other cluster has fewer than were in sight.
  host.few = true;
  rerender({ id: 'b' });
  await settle();
  expect(result.current.charts).toEqual([]);
});

describe('a chart that is not rendered yet', () => {
  const show = () => renderHook(({ id }: { readonly id: string | undefined }) => Object.values(useBeside('kubernetes', useCharts('kubernetes', { id, pending: false }), picks, allowed).held), { initialProps: { id: undefined as string | undefined } });
  it('says why it stays so, when the question after it fails', async () => {
    Object.assign(host, { type: 'application', renders: 'never' });
    const { result, rerender } = show();
    await settle();
    expect(result.current[0]?.contents).toBeDefined();
    expect(result.current[0]?.outline).toBeUndefined();
    host.silent = true;
    rerender({ id: 'a' });
    await settle();
    expect(result.current[0]?.refused).toBeDefined();
  });
  it('shows nothing of what another package of the version made', async () => {
    host.type = 'application';
    const { result, rerender } = show();
    await settle();
    expect(result.current[0]?.outline).toBeDefined();
    Object.assign(host, { digest: 'b', renders: 'no' });
    rerender({ id: 'a' });
    await settle();
    expect(result.current[0]).toMatchObject({ contents: { digest: 'sha256:b' }, refused: { code: expect.any(String) as string } });
    expect(result.current[0]?.outline).toBeUndefined();
  });
});

it('asks for the charts of the other cluster also where nobody can tell the two apart', async () => {
  host.lost = new Set(['a', 'b']);
  const query = { query: '', sources: [], sort: 'name', deprecated: 'last', installed: false, updates: false };
  const { result, rerender } = renderHook(({ id }) => useCatalog('kubernetes', useCharts('kubernetes', { id, pending: false }), query, 100), { initialProps: { id: 'a' } });
  await settle();
  expect(result.current.charts).toHaveLength(1);
  rerender({ id: 'b' });
  expect(result.current).toMatchObject({ charts: [], searching: true });
  await settle();
  expect(result.current).toMatchObject({ charts: [{ name: 'web' }], searching: false });
});

it('shows what it read again, also where the page wants fewer charts than it had', async () => {
  host.many = '1.0.0';
  const query = { query: '', sources: [], sort: 'name', deprecated: 'last', installed: false, updates: false };
  const { result, rerender } = renderHook(({ wanted }) => useCatalog('kubernetes', useCharts('kubernetes', { id: 'a', pending: false }), query, wanted), { initialProps: { wanted: 30 } });
  await settle();
  await settle();
  expect(result.current.charts).toHaveLength(30);
  rerender({ wanted: 15 });
  host.many = '2.0.0';
  act(() => { result.current.again(); });
  await settle();
  await settle();
  expect(result.current.searching).toBe(false);
  const seen = () => [...new Set(result.current.charts.map(({ version }) => version))];
  expect(seen()).toEqual(['2.0.0']);
  // The old ones do not come back when it wants more again, also where nobody answers.
  host.silent = true;
  rerender({ wanted: 30 });
  expect(seen()).toEqual(['2.0.0']);
  await settle();
  expect(seen()).toEqual(['2.0.0']);
});

it('asks the plugin itself only for a page that is in no cluster, and only where the cluster takes its time', async () => {
  vi.useFakeTimers();
  try {
    const asks = (where: { readonly here?: boolean }) => renderHook(() => useCharts('kubernetes', { id: 'a', pending: false, where }));
    const soon = asks({});
    act(() => { vi.advanceTimersByTime(1000); });
    expect(soon.result.current.subject).toMatchObject({ route: { connection: 'a' } });
    host.late = new Set(['a']);
    const free = asks({}), inside = asks({ here: true });
    expect(free.result.current.subject).toBeUndefined();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(free.result.current).toMatchObject({ subject: { route: { connection: '' } }, about: 'a' });
    // The host lets a page of a cluster ask nobody but that one.
    expect(inside.result.current.subject).toBeUndefined();
    host.late = new Set();
    free.rerender();
    expect(free.result.current.subject).toMatchObject({ route: { connection: 'a' } });
    // After a short cut it has as long again.
    host.late = new Set(['a']);
    free.rerender();
    expect(free.result.current.subject).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

describe('when the connection of the page is given up', () => {
  type Page = { readonly id: string | undefined };
  it('keeps what was read of a chart, without a word about the cluster, also when nobody answers', async () => {
    host.kube = { a: 'v1.20.0' };
    const { result, rerender } = renderHook(({ id }: Page) => { const charts = useCharts('kubernetes', { id, pending: false }); return { answer: useAnswer('kubernetes', charts, 'helm.charts.read', input, contentsOf, plainContents).answer, unsaid: useAnswer('kubernetes', charts, 'helm.charts.read', input, contentsOf).answer, beside: Object.values(useBeside('kubernetes', charts, picks, allowed).held) }; }, { initialProps: { id: 'a' } as Page });
    await settle();
    expect(result.current.answer).toMatchObject({ state: 'ready', value: { fits: 'yes' } });
    host.silent = true;
    rerender({ id: undefined });
    for (let look = 0; look < 2; look += 1) {
      expect(result.current.answer).toMatchObject({ state: 'ready', value: { name: 'web', fits: 'unknown' } });
      expect(result.current.beside[0]).toMatchObject({ contents: { name: 'web', fits: 'unknown' }, versions: { installs: 'unknown', items: [{ fits: 'unknown' }] } });
      // An answer about a cluster that nobody can clean goes.
      expect(result.current.unsaid?.state).toBe(look ? 'failed' : 'reading');
      await settle();
    }
    // Nor does it come back as something that the next cluster said.
    rerender({ id: 'b' });
    expect(result.current.answer).toMatchObject({ value: { fits: 'unknown' } });
  });
  it('leaves every chart of the catalog in its place, and marks none as installed', async () => {
    host.many = '1.0.0';
    host.kube = { a: 'v1.20.0' };
    const seen = new Set<number>(), { result, rerender } = renderHook(({ id }: Page) => {
      const charts = useCharts('kubernetes', { id, pending: false }), kubeVersion = id && host.kube[id], query = { query: '', sources: [], sort: 'name', deprecated: 'last', installed: false, updates: false, ...(kubeVersion ? { kubeVersion } : {}) };
      const catalog = useCatalog('kubernetes', charts, query, 40);
      seen.add(catalog.charts.length);
      return catalog;
    }, { initialProps: { id: 'a' } as Page });
    await settle();
    await settle();
    expect(result.current.charts).toHaveLength(40);
    expect(result.current.charts[0].installed).toBe(1);
    seen.clear();
    rerender({ id: undefined });
    expect(result.current).toMatchObject({ page: { installs: 'unknown' } });
    expect(result.current.charts.every(({ installed, update }) => installed === 0 && !update)).toBe(true);
    await settle();
    await settle();
    expect(result.current.searching).toBe(false);
    expect([...seen]).toEqual([40]);
  });
  it('leaves no list of what was installed there', async () => {
    const query = { query: '', sources: [], sort: 'name', deprecated: 'last', installed: true, updates: false };
    const { result, rerender } = renderHook(({ id }: Page) => useCatalog('kubernetes', useCharts('kubernetes', { id, pending: false }), query, 40), { initialProps: { id: 'a' } as Page });
    await settle();
    expect(result.current.charts).toHaveLength(1);
    host.silent = true;
    rerender({ id: undefined });
    expect(result.current.charts).toEqual([]);
  });
  it('stays with the version that it showed, and not with one that the cluster did not take', async () => {
    Object.assign(host, { split: true, kube: { a: 'v1.20.0' } });
    const open: readonly Picked[] = [{ source: 'repo:lab', name: 'web' }];
    const { result, rerender } = renderHook(({ id }: Page) => Object.values(useBeside('kubernetes', useCharts('kubernetes', { id, pending: false }), open, allowed).held), { initialProps: { id: 'a' } as Page });
    await settle();
    expect(result.current[0]?.version).toBe('1.0.0');
    rerender({ id: undefined });
    await settle();
    expect(result.current[0]).toMatchObject({ version: '1.0.0', versions: { items: [{ fits: 'unknown' }, { fits: 'unknown' }] }, contents: { name: 'web' } });
    // It comes back, and its Kubernetes is known only later.
    host.kube = {};
    rerender({ id: 'a' });
    await settle();
    expect(result.current[0]?.version).toBe('1.0.0');
    host.kube = { a: 'v1.35.0' };
    rerender({ id: 'a' });
    await settle();
    expect(result.current[0]?.version).toBe('1.0.0');
  });
  it('takes a version that is new in the source, where no cluster ever judged one', async () => {
    host.fits = 'unknown';
    const open: readonly Picked[] = [{ source: 'repo:lab', name: 'web' }];
    const { result, rerender } = renderHook(({ id }: Page) => Object.values(useBeside('kubernetes', useCharts('kubernetes', { id, pending: false }), open, allowed).held), { initialProps: { id: undefined } as Page });
    await settle();
    expect(result.current[0]?.version).toBe('1.0.0');
    host.split = true;
    host.lost = new Set(['a']);
    rerender({ id: 'a' });
    await settle();
    expect(result.current[0]?.version).toBe('2.0.0');
  });
});
