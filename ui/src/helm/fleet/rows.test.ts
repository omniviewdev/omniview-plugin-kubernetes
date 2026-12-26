import type { ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { expect, it } from 'vitest';

import { withPicked } from '../charts/model';
import { unknown, type ReleaseRow } from '../views/facts';
import { nothingChosen } from '../wizard';

import { chartIn, installIn, reviewIn, reviewTarget } from './links';
import { choiceId, groupLines, homeOf, homesOf, newerIn, sourcesIn, tookId, updateOf, updateRows, type Offer, type Source } from './newer';
import { behindIn, chartLines, clustersOf, fleetRows, grouped, type Cluster, type Reading } from './rows';
import { compareVersions } from './semver';

const now = '2026-12-24T12:00:00.000Z', earlier = '2026-12-24T10:00:00.000Z';
const row = (name: string, more: Partial<ReleaseRow> = {}): ReleaseRow => ({ key: name, name, namespace: 'shop', revision: 1, status: 'Deployed', chart: 'web', version: '1.0.0', updated: earlier, health: unknown('Not read'), manager: unknown('Not read'), ...more });
const connection = (key: string, state: ConnectionV1['state'] = 'connected'): ConnectionV1 => ({ key, name: key, labels: {}, state, word: state, role: 'stopped' });
const cluster = (id: string, rows: readonly ReleaseRow[], more: Partial<Cluster> = {}): Cluster => ({ id, label: id, state: 'live', at: now, rows, connection: connection(id), old: more.state === 'away', ...more });

it('orders versions as Semantic Versioning does', () => {
  const order = ['nightly', '0.9.9', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.2.0', '1.10.0', '2.0.0'];
  expect([...order].reverse().sort(compareVersions)).toEqual(order);
  expect(compareVersions('v1.0.0+one', '1.0.0+two')).toBe(0);
});

it('keeps what was read of a cluster that went away, and nothing of one whose login is gone', () => {
  const live: Reading = { state: 'live', rows: [row('new')], at: now }, last = { rows: [row('old')], at: earlier };
  const names = (state: ConnectionV1['state'], reading?: Reading) => { const [found] = clustersOf([connection('eu', state)], new Map(reading ? [['eu', reading]] : []), new Map([['eu', last]])); return [found.state, found.at, found.rows.map(({ name }) => name)]; };
  expect(names('connected', live)).toEqual(['live', now, ['new']]);
  // A reading of before the connection went away never counts as one of now.
  expect(names('disconnected', live)).toEqual(['away', earlier, ['old']]);
  expect(names('unreachable')).toEqual(['away', earlier, ['old']]);
  expect(names('connected')).toEqual(['reading', earlier, ['old']]);
  for (const state of ['unauthorized', 'forbidden'] as const) expect(names(state, live)).toEqual(['away', undefined, []]);
  // Rows that arrive during the first read are of now, and the kept ones are not.
  const olds = [{ state: 'reading' as const, rows: [row('new')], at: now }, { state: 'reading' as const, rows: [] }].map(reading => clustersOf([connection('eu')], new Map([['eu', reading]]), new Map([['eu', last]]))[0].old);
  expect(olds).toEqual([false, true]);
  // An empty answer is an answer, and a refusal ends what was known.
  expect(names('connected', { state: 'live', rows: [], at: now })).toEqual(['live', now, []]);
  expect(names('connected', { state: 'denied', rows: [] })).toEqual(['denied', undefined, []]);
});

it('puts what needs a look first over all clusters, and tells releases of one name apart', () => {
  const rows = fleetRows([cluster('eu', [row('web'), row('api', { status: 'Failed' })]), cluster('us', [row('web', { updated: now }), row('api', { status: 'Failed', updated: now })], { state: 'away', at: earlier })], now);
  expect(rows.map(({ clusterLabel, name, since }) => [clusterLabel, name, since])).toEqual([['eu', 'api', undefined], ['us', 'api', earlier], ['eu', 'web', undefined], ['us', 'web', earlier]]);
  expect(new Set(rows.map(({ key }) => key)).size).toBe(4);
});

it('keeps the rows of a group together, the group that needs a look most first', () => {
  const rows = fleetRows([cluster('a', [row('one'), row('two')]), cluster('b', [row('three', { status: 'Failed' }), row('four')])], now);
  expect(grouped(rows, 'cluster').map(({ clusterLabel }) => clusterLabel)).toEqual(['b', 'b', 'a', 'a']);
});

const everywhere = () => ['lab'];
it('says which cluster is behind the newest version that runs', () => {
  const lines = chartLines(fleetRows([
    cluster('eu', [row('web', { version: '1.9.0' }), row('db', { chart: 'pg', version: '2.0.0' })]),
    cluster('us', [row('web', { version: '1.10.0' }), row('web-old', { version: '1.9.0' }), row('db', { chart: 'pg', version: 'v2.0.0' })]),
    cluster('dev', [row('web', { version: '2.0.0-rc.1' }), row('gone', { version: '0.1.0', status: 'Uninstalled' }), row('unread', { chart: undefined, version: undefined })]),
  ], now), everywhere);
  // Two spellings of one version do not differ.
  expect(lines.map(({ chart, differs }) => [chart, differs])).toEqual([['web', true], ['pg', false]]);
  expect(lines[0].cells.get('us')).toEqual([{ version: '1.9.0', behind: '1.10.0', releases: ['shop/web-old'] }, { version: '1.10.0', behind: undefined, releases: ['shop/web'] }]);
  expect(lines[0].cells.get('dev')?.map(({ version, behind }) => [version, behind])).toEqual([['2.0.0-rc.1', undefined]]);
  expect(Object.fromEntries(behindIn(lines))).toEqual({ eu: 1, us: 1 });
});

it('calls a version behind only within one chart, and only one that can be ordered', () => {
  const versions = (homes: (row: { readonly version?: string | undefined }) => readonly string[], ...all: readonly string[]) => {
    const [line] = chartLines(fleetRows(all.map((version, at) => cluster(`c${at}`, [row('web', { version })])), now), homes);
    return all.map((_, at) => line.cells.get(`c${at}`)?.[0].behind);
  };
  // Two charts of one name from two places have nothing to do with each other, and of one from nowhere nobody knows.
  expect(versions(({ version }) => version === '1.0.0' ? ['one'] : ['two'], '1.0.0', '2.0.0')).toEqual([undefined, undefined]);
  expect(versions(() => [], '1.0.0', '2.0.0')).toEqual([undefined, undefined]);
  expect(versions(({ version }) => version === '1.0.0' ? ['one', 'two'] : ['two'], '1.0.0', '2.0.0')).toEqual(['2.0.0', undefined]);
  expect(versions(everywhere, 'nightly', '1.2.0')).toEqual([undefined, undefined]);
  // A release is behind a release alone, and a pre-release is behind everything newer.
  expect(versions(everywhere, '1.0.0', '2.0.0-rc.1', '2.0.0-rc.2')).toEqual([undefined, '2.0.0-rc.2', undefined]);
  expect(versions(everywhere, '2.0.0-rc.1', '2.0.0')).toEqual(['2.0.0', undefined]);
});

const offer = (source: string, more: Partial<Offer> = {}): Offer => ({ source, label: source, newest: '1.1.0', step: 'Minor', deprecated: false, listed: true, has: true, ...more });
const source = (id: string, found?: Offer, more: Partial<Source> = {}): Source => ({ id, label: id, address: '', mark: '', state: 'ready', offers: new Map([['web 1.0.0 ', found]]), ...more });
it('takes a source for the one of a release only when it has the installed version, or when the person said so', () => {
  const verdict = (...sources: readonly Source[]) => updateOf(row('web'), sources).verdict, current = { step: 'Up to date' as const, newest: '1.0.0' }, foreign = { step: 'Major' as const, newest: '9.0.0', listed: false };
  expect(verdict(source('a', offer('a')))).toBe('Minor');
  expect(updateOf(row('web'), [source('a', offer('a', foreign))])).toMatchObject({ verdict: 'Source?', from: undefined });
  // Another chart of the same name does not make the one that has the installed version doubtful.
  expect(updateOf(row('web'), [source('a', offer('a')), source('b', offer('b', foreign))])).toMatchObject({ verdict: 'Minor', from: { source: 'a' } });
  expect(updateOf(row('web'), [source('a', offer('a')), source('b', offer('b'))])).toMatchObject({ verdict: 'Several sources', from: undefined });
  expect(verdict(source('a', offer('a', current)), source('b', offer('b', current)))).toBe('Up to date');
  // Nothing newer and no proof: nothing to choose, and nothing to say but that it is not there.
  expect(verdict(source('a', offer('a', { ...current, listed: false })))).toBe('Not found');
  expect(updateOf(row('web'), [source('a', offer('a')), source('b', offer('b', foreign))], choiceId({ id: 'b', mark: '' }))).toMatchObject({ verdict: 'Major', from: { source: 'b' }, chosen: true });
  // The chosen source has the chart no more: the choice says nothing.
  expect(updateOf(row('web'), [source('a', offer('a', foreign)), source('b')], choiceId({ id: 'b', mark: '' }))).toMatchObject({ verdict: 'Source?', from: undefined });
  // What another chart of the name became says nothing of this one.
  expect(updateOf(row('web'), [source('a', offer('a', { ...foreign, deprecated: true }))]).deprecated).toBe(false);
  expect(homesOf(row('web'), [source('a', offer('a')), source('b', offer('b', foreign))])).toEqual(['a']);
  expect(homesOf(row('web'), [source('a', offer('a')), source('b', offer('b', foreign))], choiceId({ id: 'b', mark: '' }))).toEqual(['b']);
});
it('never takes another source in the place of the chosen one', () => {
  const chosen = choiceId({ id: 'gone', mark: 'm' }), only = [source('a', offer('a'))];
  expect(updateOf(row('web'), only)).toMatchObject({ verdict: 'Minor', from: { source: 'a' } });
  // The source was removed, or another one has its name now.
  expect(updateOf(row('web'), only, chosen)).toMatchObject({ verdict: 'Source?', from: undefined, chosen: false });
  expect(homesOf(row('web'), only, chosen)).toEqual([]);
  // It is there and cannot be read at the moment, so nobody has to choose again.
  const silent = source('gone', undefined, { state: 'failed', offers: new Map(), mark: 'm' });
  expect(updateOf(row('web'), [...only, silent], chosen)).toMatchObject({ verdict: 'Unknown', from: undefined });
});
it('takes the source that Omniview took the chart from, and lets the versions decide where that is gone', () => {
  const took = tookId({ id: 'b', mark: '' }), foreign = { step: 'Major' as const, newest: '9.0.0', listed: false }, mine = source('a', offer('a'));
  // Nobody has to choose, and nobody did.
  expect(updateOf(row('web'), [mine, source('b', offer('b', foreign))], took)).toMatchObject({ verdict: 'Major', from: { source: 'b' }, chosen: false });
  expect(updateOf(row('web'), [mine], took)).toMatchObject({ verdict: 'Minor', from: { source: 'a' } });
  // It is there and cannot be read: no other one takes its place.
  expect(updateOf(row('web'), [mine, source('b', undefined, { state: 'failed', offers: new Map() })], took)).toMatchObject({ verdict: 'Unknown', from: undefined });
});
it('counts a registry with the installed version among those that it could be', () => {
  const tagged = source('oci:r', offer('oci:r', { listed: false }), { state: 'registry' }), both = [source('a', offer('a')), tagged];
  expect(updateOf(row('web'), both)).toMatchObject({ verdict: 'Several sources', from: undefined });
  expect(homeOf([offer('a'), offer('oci:r', { listed: false })], undefined)).toEqual({ why: 'Several sources' });
  // Alone it proves nothing, but who looks at its chart sees where the upgrade comes from.
  expect(homeOf([offer('oci:r', { listed: false })], undefined)).toEqual({ why: 'Source?' });
  expect(homeOf([offer('oci:r', { listed: false })], undefined, 'oci:r').from?.source).toBe('oci:r');
  expect(homeOf([offer('a')], undefined, 'oci:r').from?.source).toBe('a');
});
it('says that a chart is nowhere only when every index answered', () => {
  const verdict = (...sources: readonly Source[]) => updateOf(row('web'), sources).verdict;
  expect(verdict(source('a'), source('b'))).toBe('Not found');
  expect(verdict(source('a'), source('b', undefined, { state: 'failed', offers: new Map() }))).toBe('Unknown');
  expect(verdict(source('a'), source('b', undefined, { state: 'none', offers: new Map() }))).toBe('Unknown');
  expect(verdict(source('a'), source('b', undefined, { state: 'reading', offers: new Map() }))).toBe('Checking');
  expect(verdict(source('oci', undefined, { state: 'registry', offers: new Map() }))).toBe('Unknown');
  expect(verdict()).toBe('Unknown');
  expect(updateOf(row('web', { chart: undefined }), [source('a')]).verdict).toBe('Unknown');
});
it('does not call a record unknown that is still being read', () => {
  const rows = fleetRows([cluster('eu', [row('a', { chart: undefined, version: undefined, awaited: true })])], now);
  expect(updateRows(rows, [source('lab')], () => undefined)).toMatchObject({ rows: [], checking: true });
});

it('puts the releases of one step of a chart together, and unfolds them', () => {
  const rows = updateRows(fleetRows([cluster('eu', [row('web'), row('shop', { version: '1.0.1' })]), cluster('us', [row('web')])], now),
    [{ ...source('a'), offers: new Map([['web 1.0.0 ', offer('a')], ['web 1.0.1 ', offer('a')]]) }], () => undefined).rows;
  const told = (open: (key: string) => boolean) => groupLines(rows, open).map(({ group, name, cluster }) => group ? [group.rows.length, group.clusters, group.open] : [name, cluster]);
  expect(told(() => false)).toEqual([[2, 2, false], [1, 1, false]]);
  expect(told(key => key.includes('"1.0.0"'))).toEqual([[2, 2, true], ['web', 'eu'], ['web', 'us'], [1, 1, false]]);
  expect(new Set(groupLines(rows, () => true).map(({ key }) => key)).size).toBe(5);
});

it('leaves out what is up to date, but not a chart that its author gave up', () => {
  const rows = fleetRows([cluster('eu', [row('web'), row('gone', { status: 'Uninstalled' })])], now), current = { step: 'Up to date' as const, newest: '1.0.0' };
  expect(updateRows(rows, [source('a', offer('a', current))], () => undefined)).toMatchObject({ rows: [], current: 1, total: 1 });
  expect(updateRows(rows, [source('a', offer('a', { ...current, deprecated: true }))], () => undefined).rows.map(({ name, deprecated }) => [name, deprecated])).toEqual([['web', true]]);
});

it('takes no answer that it cannot verify', () => {
  const asked = [{ name: 'web', version: '1.0.0', app: '7' }], one = { at: 0, name: 'web', version: '1.0.0', newest: '1.1.0', step: 'minor', deprecated: false, listed: true };
  const answer = (installed: unknown, more: object = {}) => sourcesIn({ sources: [{ id: 'repo:a', state: 'ready', address: 'https://a.test', fetched: now, installed, ...more }] }, asked);
  expect(answer([one])?.[0].offers.get('web 1.0.0 7')).toMatchObject({ source: 'repo:a', step: 'Minor', newest: '1.1.0' });
  expect(answer([])?.[0].offers.has('web 1.0.0 7')).toBe(true);
  // Of a registry nobody knows what it does not have.
  expect(answer([], { state: 'notListed' })?.[0]).toMatchObject({ state: 'registry', offers: new Map() });
  for (const wrong of [undefined, [{ ...one, step: 'sideways' }], [{ ...one, at: 1 }], [{ ...one, version: '2.0.0' }]]) expect(answer(wrong)).toBeUndefined();
  expect(answer([one], { state: 'new' })).toBeUndefined();
});

it('offers what a registry has whose versions somebody looked at, and calls no chart missing for one that nobody did', () => {
  const registry = (found?: Offer) => source('oci:r', found, { state: 'registry', offers: new Map(found ? [['web 1.0.0 ', found]] : []) });
  // A tag of the installed version proves nothing, so the person says whether the release is from there.
  const tagged = registry(offer('oci:r', { listed: false }));
  expect(updateOf(row('web'), [source('a'), tagged])).toMatchObject({ verdict: 'Source?', from: undefined });
  expect(updateOf(row('web'), [source('a'), tagged], choiceId(tagged))).toMatchObject({ verdict: 'Minor', from: { source: 'oci:r' }, chosen: true });
  // It has the version and nothing newer: it was found, and nobody knows whether it is from there.
  expect(updateOf(row('web'), [source('a'), registry(offer('oci:r', { listed: false, step: 'Up to date', newest: '1.0.0' }))]).verdict).toBe('Unknown');
  expect(updateOf(row('web'), [source('a', offer('a')), registry()]).verdict).toBe('Minor');
});

it('names the cluster, the release and the chart of a review in its link', () => {
  const target = reviewIn('kubernetes', 'eu', { namespace: 'shop', name: 'web' }, { source: 'repo:lab', mark: 'm', name: 'web', version: '1.1.0', digest: 'd' });
  if (!('resource' in target)) throw new Error('not a resource');
  expect(target.resource.connection).toBe('eu');
  const page = reviewTarget(target.resource.reference.address);
  expect(page).toEqual({ page: 'helm-upgrade', params: { namespace: 'shop', name: 'web', source: 'repo:lab', chart: 'web', version: '1.1.0', mark: 'm', digest: 'd' } });
  expect(chartIn(page!.params!)).toEqual({ source: 'repository', repository: 'lab', mark: 'm', chart: 'web', version: '1.1.0', digest: 'd' });
  expect(chartIn({ source: 'repo:lab', chart: 'web', version: '1.1.0' })).toMatchObject({ repository: '' });
  expect(chartIn({ source: 'oci:registry.example.com/charts', chart: 'web', version: '1.1.0' })).toEqual({ source: 'oci', reference: 'oci://registry.example.com/charts/web', tag: '1.1.0', digest: '' });
  const digest = `sha256:${'a'.repeat(64)}`, given = chartIn({ source: 'repo:lab', chart: 'web', version: '1.1.0', digest });
  expect(given.digest).toBe(digest);
  // The digest is of that package alone.
  expect(withPicked({ ...nothingChosen, source: 'release', ...given }, { version: '1.2.0' })).toMatchObject({ version: '1.2.0', digest: '' });
  expect(withPicked({ ...nothingChosen, source: 'release', ...given }, {})).toMatchObject({ version: '1.1.0', digest });
  for (const params of [{}, { source: 'repo:lab', chart: 'web' }, { source: 'file:/etc', chart: 'web', version: '1.1.0' }]) expect(chartIn(params)).toEqual({});
  const params = { repository: 'lab', mark: 'm', chart: 'web', version: '1.0.0', digest: 'sha256:a' }, install = installIn('kubernetes', 'eu', 'web', params);
  expect('resource' in install && [install.resource.connection, reviewTarget(install.resource.reference.address)]).toEqual(['eu', { page: 'helm-install', params }]);
  // A copy has a page of its own, whose tab says of which release it is.
  const copy = installIn('kubernetes', 'eu', 'shop', { ...params, fromCluster: 'us', fromNamespace: 'pay', fromName: 'shop' });
  expect('resource' in copy && reviewTarget(copy.resource.reference.address)).toEqual({ page: 'helm-copy', params: { ...params, fromCluster: 'us', fromNamespace: 'pay', fromName: 'shop', copy: 'Copy shop' } });
  expect(reviewTarget({ type: 'helm:install-review', id: 'web', scope: [{ dimension: 'step', value: 'review' }] })).toBeUndefined();
  expect(reviewTarget({ type: 'helm:releases', id: 'web', scope: [{ dimension: 'namespace', value: 'shop' }] })).toBeUndefined();
});

it('makes no rows again of a cluster that said nothing new', () => {
  const quiet = cluster('eu', [row('web')]), before = fleetRows([quiet, cluster('us', [row('api')])], now), after = fleetRows([quiet, cluster('us', [row('api', { status: 'Failed' })])], now);
  expect(after.find(({ cluster }) => cluster === 'eu')).toBe(before.find(({ cluster }) => cluster === 'eu'));
  expect(after[0].cluster).toBe('us');
});

it('merges the clusters into the same order as a sort of all rows', () => {
  const clusters = Array.from({ length: 7 }, (_, at) => cluster(`c${at}`, Array.from({ length: 40 }, (_, index) => row(`r${index}`, { status: (index * 7 + at) % 11 === 0 ? 'Failed' : 'Deployed', updated: new Date(Date.parse(earlier) - ((index * 13 + at) % 17) * 1000).toISOString() }))));
  const rows = fleetRows(clusters, now);
  expect(rows).toEqual([...rows].sort((a, b) => a.rank - b.rank || b.time - a.time || (a.key < b.key ? -1 : 1)));
  expect(rows).toHaveLength(280);
});

it('names the newer chart of a release from its own source alone', () => {
  const newer = (sources: readonly Source[], chosen?: string) => newerIn(sources)(row('web'), chosen);
  expect(newer([source('repo:a', offer('repo:a', { mark: 'm', digest: 'sha256:1' }))])).toEqual({ source: 'repo:a', mark: 'm', name: 'web', version: '1.1.0', digest: 'sha256:1' });
  const two = [source('a', offer('a')), source('b', offer('b', { newest: '3.0.0', step: 'Major' }))];
  expect(newer(two)).toBeUndefined();
  expect(newer(two, choiceId({ id: 'b', mark: '' }))).toMatchObject({ source: 'b', version: '3.0.0' });
  // Another chart of the name, an index that was never fetched, one that is still read, and no source at all.
  expect(newer([source('a', offer('a', { listed: false }))])).toBeUndefined();
  expect(newer([source('a', undefined, { state: 'none', offers: new Map() })])).toBeUndefined();
  expect(newer([source('a', offer('a')), source('b', undefined, { state: 'reading', offers: new Map() })])).toBeUndefined();
  expect(newer([])).toBeUndefined();
  // One that could not be read can have the installed version too. The choice of a person stands.
  for (const state of ['none', 'failed'] as const) {
    const some = [source('a', offer('a')), source('b', undefined, { state, offers: new Map() })];
    expect(newer(some)).toBeUndefined();
    expect(newer(some, choiceId({ id: 'a', mark: '' }))).toMatchObject({ source: 'a' });
  }
});

it('says of no update that it is there before the sources answered for the Kubernetes of the cluster', () => {
  const plain = { name: 'web', version: '1.0.0', app: '7' }, answer = { sources: [{ id: 'repo:lab', label: 'lab', mark: 'm', address: '', state: 'ready', installed: [{ at: 0, name: 'web', version: '1.0.0', newest: '2.0.0', step: 'major', has: true, listed: true }] }] };
  expect(updateOf({ chart: 'web', version: '1.0.0', app: '7', kube: 'v1.20.0' }, sourcesIn(answer, [plain])!).verdict).toBe('Checking');
});
