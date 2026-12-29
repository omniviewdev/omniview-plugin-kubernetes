import { LinkProvider, MenuHost, ThemeProvider, type LinkTarget } from '@omniviewdev/kit';
import type { ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import storefront from './answers/storefront.json';
import type { Fleet } from './fleet/clusters';
import type { Holds } from './fleet/holds';
import type { Source, Verdict } from './fleet/newer';
import { AllReleases } from './fleet/releases';
import { clustersOf, fleetRows } from './fleet/rows';
import { Updates } from './fleet/updates';
import { factsOf, rowOf } from './record';
import { ALL_RELEASES_PAGE, UPDATES_PAGE } from './releases';
import { textIn } from './testing';
import { denied, known, unknown, type Params, type ReleaseAct, type ReleaseRow } from './views/facts';
import { ReleaseList } from './views/list';
import { markStuck } from './views/listing';
import { Resources } from './views/resources';
import { LOADING } from './views/words';

// A count that is a link says how many rows a person finds behind it.

const now = '2026-12-24T12:00:00.000Z', recent = '2026-12-24T11:59:00Z', old = '2026-12-24T08:00:00Z';
const release = (name: string, body: Record<string, unknown> = {}, more: Partial<ReleaseRow> = {}): ReleaseRow =>
  ({ ...rowOf({ metadata: { name, namespace: 'shop' }, revision: 3, status: 'deployed', chart: 'web', chartVersion: '1.0.0', updated: old, firstDeployed: '2026-12-01T08:00:00Z', payload: 'read', ...body }, { key: name })!, health: known({ word: 'Ready' }), ...more });
const upgrade = (name: string, updated: string, more?: Partial<ReleaseRow>) => release(name, { status: 'pending-upgrade', updated }, more);

const failed = [release('failed-a', { status: 'failed' }), release('failed-b', { status: 'failed', chart: 'api', chartVersion: '2.0.0' })];
const stuck = [upgrade('stuck-a', old), upgrade('stuck-b', old, { health: known({ word: 'Degraded' }) }), release('stuck-c', { status: 'pending-rollback', updated: old })];
/** Each of them needs a look or has no result yet, and none of them is stuck or failed. */
const others = [
  release('well'), upgrade('goes-on', recent), upgrade('goes-on-degraded', recent, { health: known({ word: 'Degraded' }) }), upgrade('goes-on-held', recent, { health: known({ word: 'Progressing', problem: true }) }),
  release('missing', {}, { health: known({ word: 'Missing' }) }), release('refused', {}, { health: denied('list pods') }), release('silent', {}, { health: unknown('No answer') }),
  release('health-on-its-way', {}, { health: { ...unknown('Not read yet'), word: LOADING } }), release('superseded', { status: 'superseded' }), release('unreadable', { status: 'unreadable' }),
];
const mixes = { failed: [...failed, ...others], stuck: [...stuck, ...others], both: [...failed, ...stuck, ...others] };
type Mix = keyof typeof mixes;

const connection = { id: 'eu', label: 'eu', releaseVisual: 'type:release' };
const fleetOf = (rows: readonly ReleaseRow[]): Fleet => ({
  clusters: clustersOf(['eu', 'us'].map(key => ({ key, name: key, identity: { visual: `conn:kubernetes/${key}`, name: key }, labels: {}, state: 'connected', word: 'Connected', role: 'healthy' }) as ConnectionV1), new Map([['eu', { state: 'live', rows, at: now }], ['us', { state: 'live', rows: rows.slice(0, 1), at: now }]]), new Map()),
  now, state: 'ready', connect: async () => ({ ok: true }), refresh() {}, readers: null,
});
/** Two sources on this machine. The rows of `web` and `api` have a newer chart, nobody has `gone`, and nobody knows which source `queue` is from. */
const offer = (source: string, step: Verdict, listed: boolean, deprecated = false) => ({ source, label: source, newest: '9.0.0', step, deprecated, has: true, listed });
const sourceOf = (id: string, offers: Source['offers']): Source => ({ id, label: id, address: `https://${id}.test`, mark: id, state: 'ready', fetched: recent, offers });
const sources = [
  sourceOf('one', new Map([['web 1.0.0 ', offer('one', 'Minor', true)], ['api 2.0.0 ', offer('one', 'Major', true, true)], ['queue 1.0.0 ', offer('one', 'Major', false)], ['gone 1.0.0 ', undefined]])),
  sourceOf('two', new Map([['web 1.0.0 ', undefined], ['api 2.0.0 ', undefined], ['queue 1.0.0 ', offer('two', 'Patch', false)], ['gone 1.0.0 ', undefined]])),
];
const charts = ['queue', 'gone'].map(chart => release(`of-${chart}`, { chart }));
const holds: Holds = { holdOf: ({ name }) => name === 'well' ? 'held' : undefined, heldAt: () => undefined, heldSomewhere: () => false, hold: async () => undefined, waiting: false, retry() {} };
const facts = factsOf(rowOf(storefront.detail, { key: 'a' })!, storefront.detail, { connection, now, reading: { state: 'read', at: now } });
const states = { failed: ['error'], stuck: ['attention'], both: ['error', 'attention'] } as const;
const way: ReleaseAct = { copy: async () => undefined, openReleases() {}, openTab() {}, setParams() {}, link: { tab: (_, params) => ({ page: 'here', params: params as Record<string, string> }) } };
const pages = {
  'Helm releases': (rows: readonly ReleaseRow[], params: Params) => <ReleaseList params={params}
    facts={{ connection, now, storage: 'Secrets', state: { kind: 'ready' }, reading: { state: 'live', at: now }, rows: markStuck(rows, now), complete: true, namespaces: { limited: [] } }}
    act={{ link: () => ({ page: 'helm-release' }), open() {}, where: conditions => ({ page: 'here', params: conditions as Record<string, string> }), setParams() {}, copy: async () => undefined }} />,
  'All Helm releases': (rows: readonly ReleaseRow[], params: Params) => { const fleet = fleetOf(rows); return <AllReleases plugin="kubernetes" fleet={fleet} rows={fleetRows(fleet.clusters, now)} params={params} setParams={() => undefined} layout={undefined} />; },
  'Chart updates': (rows: readonly ReleaseRow[], params: Params) => { const fleet = fleetOf([...rows, ...charts]); return <Updates plugin="kubernetes" fleet={fleet} rows={fleetRows(fleet.clusters, now)} params={params} setParams={() => undefined} layout={undefined}
    comparison={{ state: 'ready', sources, fetching: false }} choices={{ chosenFor: () => undefined, choose: async () => undefined }} holds={holds} />; },
  Resources: (_: readonly ReleaseRow[], params: Params, mix: Mix) => <Resources act={way} params={params}
    facts={{ ...facts, members: facts.members.map((member, at) => ({ ...member, live: known({ state: { role: states[mix][at] ?? 'healthy', label: 'As it is' } }) })) }} />,
};
const labelsOf = (page: keyof typeof pages, mix: Mix) => page === 'Resources' ? [mix === 'both' ? 'need attention' : 'needs attention'] : page === 'Chart updates' ? ['minor', 'held', 'not found', 'source?', ...(mix === 'stuck' ? [] : ['major', 'deprecated'])]
  : ['missing', 'degraded', 'running', 'unreadable', ...(mix === 'stuck' ? [] : ['failed']), ...(mix === 'failed' ? [] : ['stuck'])];

const links = { hrefOf: (target: LinkTarget) => `#${JSON.stringify(target)}`, onOpen: () => undefined, resources: { hrefOf: () => '#', onOpen: () => undefined } };
const draw = (view: ReactNode) => { cleanup(); render(<ThemeProvider themeId="void"><LinkProvider handler={links as never}><MenuHost>{view}</MenuHost></LinkProvider></ThemeProvider>); };
/** How many things the lines of the table stand for: a line for a group says its number. */
const rowsShown = () => [...document.querySelectorAll('tbody tr')].map(line => /(\d+) releases? · /.exec(textIn(line))?.[1]).reduce((sum, count) => sum + Number(count ?? 1), 0);
const own = ['here', ALL_RELEASES_PAGE, UPDATES_PAGE];
/** Each count of a page that links to a part of its own list, and how many rows are there once it is followed. */
function followed(view: (params: Params) => ReactNode) {
  draw(view({}));
  const counts = [...document.querySelectorAll('a')].flatMap(link => { const said = /^(\d+) (.+)$/.exec(textIn(link)); return said ? [{ count: Number(said[1]), label: said[2]!, to: JSON.parse(link.getAttribute('href')!.slice(1)) as { page: string; params?: Params } }] : []; });
  return counts.filter(({ to }) => own.includes(to.page)).map(({ count, label, to }) => { draw(view(to.params!)); return { label, count, rows: rowsShown() }; });
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 3000 }, offsetWidth: { get: () => 1400 }, clientHeight: { get: () => 3000 }, clientWidth: { get: () => 1400 } });
});
afterEach(cleanup);

it.each((Object.keys(pages) as (keyof typeof pages)[]).flatMap(page => (Object.keys(mixes) as Mix[]).map(mix => [page, mix] as const)))('%s, with %s: each count leads to as many rows', (page, mix) => {
  const counts = followed(params => pages[page](mixes[mix], params, mix)), labels = counts.map(({ label }) => label);
  expect(labels).toEqual(expect.arrayContaining(labelsOf(page, mix)));
  expect(counts.filter(({ count, rows }) => count !== rows)).toEqual([]);
});
