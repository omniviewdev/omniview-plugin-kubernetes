import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue, valueToJSON, type DataState, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import checkout from './answers/checkout.json';
import mixed from './answers/mixed';
import broken from './answers/pull-broken.json';
import retired from './answers/retired.json';
import storefront from './answers/storefront.json';
import { comparisonOf, factsOf, rowOf, storedTextOf } from './record';
import { compareOf, listOf, manifestOf, projection, RELEASE_TYPE, RELEASE_VISUAL, releaseOf, releasesOf } from './releases';
import { readingOf } from './snapshot';
import { snapshotOf } from './source';
import { chosenIn, conditionOf } from './views/conditions';
import { changeParts } from './views/differences';
import { coverageLine, known, unknown, valueOf, type ReleaseRow } from './views/facts';
import { byAttention } from './views/listing';
import { evidenceOf, issueOf, liveFace } from './views/objects';

const PLUGIN = 'kubernetes';
const connection = { id: 'work', label: 'work', releaseVisual: RELEASE_VISUAL };
const list = listOf(PLUGIN, connection.id, [])!;
const ready: DataState = { phase: 'ready', coverage: 'complete', freshness: 'live', source: { owner: 'helm', key: 'read' } };
const now = '2026-01-10T00:00:00Z';

function record(namespace: string, fields: Record<string, unknown> = {}): HostRecord {
  const name = 'checkout';
  return {
    key: `row:${namespace}`, addressKey: `address:${namespace}`, targetId: 'resolved',
    route: { connection: connection.id },
    record: {
      reference: { address: {
        provider: 'kubernetes', authority: 'fixture', type: RELEASE_TYPE, id: name,
        scope: [{ dimension: 'namespace', value: namespace }],
      } },
      coverage: { kind: 'partial', paths: [] }, representation: { id: 'helm.release', revision: '1' },
      ...tellBody(jsonToValue({
        metadata: { name, namespace }, status: 'deployed', revision: 12,
        chart: 'store', chartVersion: '2.1.0', appVersion: '1.0.1', updated: '2026-01-01T00:00:00Z', ...fields,
      })),
    },
  };
}
const rowsOf = (...records: HostRecord[]): readonly ReleaseRow[] => records.flatMap(item => releasesOf([item], list)!);
function facts(fields: Record<string, unknown> = {}) {
  const host = record('payments', fields);
  return factsOf(releasesOf([host], list)![0]!, host.record.body, { connection, now, reading: { state: 'read', at: now } });
}

describe('release discovery', () => {
  it('asks for nothing without a connection, and for no release without both its names', () => {
    expect(releaseOf(PLUGIN, connection.id, undefined, 'checkout')).toBeUndefined();
    expect(listOf(PLUGIN, undefined, [])).toBeUndefined();
  });

  it('keeps namesakes separate, reads a detail by both dimensions, and never widens a scoped read', () => {
    const a = record('payments');
    const b = record('sandbox');
    const [first, second] = releasesOf([a, b], list)!;
    expect(first!.key).not.toBe(second!.key);
    // A name that a person typed is read, whether anybody could list it or not.
    const scoped = listOf(PLUGIN, connection.id, ['payments'])!;
    expect(scoped.scope[0]).toEqual({ dimension: 'namespace', match: 'oneOf', values: ['payments'] });
    expect(releasesOf([a], scoped)).toEqual([first]);
    expect(releasesOf([b], scoped)).toBeUndefined();
    const detail = releaseOf(PLUGIN, connection.id, 'sandbox', 'checkout')!;
    expect(releasesOf([a], detail)).toBeUndefined();
    expect(releasesOf([b, b], detail)).toBeUndefined();
    expect(releasesOf([b], detail)).toEqual([second]);
  });

  it('rejects a mismatched address, connection or revision rather than showing an empty result', () => {
    const other = record('payments');
    other.route.connection = 'unrelated';
    for (const invalid of [other, record('payments', { revision: 0 }), record('payments', { metadata: { name: 'other', namespace: 'payments' } })]) {
      expect(snapshotOf(ready, releasesOf([invalid], list), '').state.kind).toBe('failed');
    }
  });

  it('sorts attention first and then the most recent, by what Helm stored alone', () => {
    const rows = rowsOf(
      record('a', { status: 'uninstalled', updated: '2026-01-09T00:00:00Z' }), record('b', { status: 'deployed', updated: '2026-01-01T00:00:00Z' }),
      record('c', { status: 'pending-upgrade' }), record('d', { status: 'deployed', updated: '2026-01-02T00:00:00Z' }),
      record('e', { status: 'unreadable' }), record('f', { status: 'failed', updated: '2020-01-01T00:00:00Z' }),
      record('g', { status: 'a-word-from-a-later-helm' }), record('h', { status: 'superseded', updated: '2019-01-01T00:00:00Z' }),
      record('i', { status: 'failed', updated: '2021-01-01T00:00:00Z' }),
    );
    expect(rows.toSorted(byAttention).map(row => row.namespace).join('')).toBe('ifghecdba');
    expect(rows[6]!.status).toBe('Unknown state');
  });

  it('asks the host for every field that a row reads: without its payload a row would look like a release without a chart', () => {
    const fields = projection.fields!;
    const body = { metadata: { name: 'checkout', namespace: 'shop' }, revision: 2, status: 'deployed', payload: 'pending', problem: '' };
    const asked = new Set<string>(), watched = (from: object) => new Proxy(from, { get: (of, key, me) => { asked.add(String(key)); return Reflect.get(of, key, me); } });
    expect(rowOf(watched(body), { key: 'a' })).toMatchObject({ unread: 'The record is not read yet', awaited: true });
    rowOf(watched({ ...body, payload: 'read' }), { key: 'a' });
    // Who made a revision stands on the page of the release alone.
    asked.delete('by');
    expect([...asked].filter(key => !fields.some(field => field === `/${key}` || field.startsWith(`/${key}/`)))).toEqual([]);
  });

  it('keeps a filter value whole, whatever it holds', () => {
    const values = ['1.0,beta', '100%', '%2C'];
    expect(chosenIn({ version: conditionOf(...values) }, 'version')).toEqual(values);
    expect(chosenIn({ version: '%zz' }, 'version')).toEqual(['%zz']);
  });
});

describe('a stored release', () => {
  it('says which revisions storage lost, and claims no loss when older records were left out', () => {
    const history = [9, 8, 5, 3].map(revision => ({ revision, status: 'superseded' }));
    expect(facts({ revision: 9, history }).revisions.missing).toEqual(['r1 to r2', 'r4', 'r6 to r7']);
    expect(facts({ revision: 9, history, omitted: 4 }).revisions.missing).toEqual([]);
  });

  it('says what a revision changed, and says unknown for what could not be compared', () => {
    const whole = { objectsKnown: true, valuesKnown: true };
    const row = (revision: number, change: Record<string, unknown> | null = null, fields = {}) => (
      { revision, status: 'superseded', chart: 'store', chartVersion: '1.0.0', appVersion: '1', change, ...fields });
    const history = [
      row(9, { against: 7, ...whole, differs: 1, added: 60, settings: 4, objects: [{ change: 'differs', kind: 'Secret', name: 'keys', body: 'excluded' }, { change: 'excluded', kind: 'A', name: 'b' }], values: [{ name: 'auth', settings: 3, value: 'excluded' }] }, { chartVersion: '2.0.0' }),
      row(7, { against: 6, ...whole }),
      row(6, { against: 5, ...whole, unidentified: true }),
      row(5, { against: 4 }),
      { revision: 4, status: 'unreadable', change: { against: 3 } },
      row(3, { against: 0 }),
    ];
    const read = facts({ revision: 9, history });
    const changes = read.revisions.items.map(item => item.change), parts = changes.slice(0, 3).map(change => changeParts(valueOf(change)!).map(({ id }) => id));
    // A document that names no object was not compared, so there is a part that says so.
    expect(parts).toEqual([['Chart', 'values', 'objects'], [], ['objects']]);
    expect(changes.slice(3).map(({ state }) => state)).not.toContain('known');
    expect(facts({ revision: 3, history: [row(3)], omitted: 3 }).head.change).toMatchObject({ state: 'unknown', reason: expect.stringContaining('not read') as string });
    expect(JSON.stringify(read)).not.toContain('excluded');
    // An answer without comparisons is unknown, never "no difference".
    expect(facts({ revision: 2, history: [row(2), row(1)] }).head.change.state).toBe('unknown');
  });

  it('claims nothing of the cluster while nobody looked', () => {
    const read = facts({ status: 'failed', objects: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' }], hooks: [{ kind: 'Job', name: 'load', phase: 'Failed', events: ['pre-upgrade'] }] });
    expect(read.health.state).toBe('unknown');
    expect(read.members.map(item => item.live.state)).toEqual(['unknown', 'unknown']);
    expect(coverageLine(read)).toBe('');
  });

  it('calls a hook failed where Helm wrote that of its run, but not one that Helm only stopped waiting for', () => {
    const hook = { kind: 'Job', name: 'load', phase: 'Failed', events: ['pre-upgrade'], started: '2026-12-23T19:00:00Z', completed: '2026-12-23T19:00:05Z', ran: true }, of = (more: object) => facts({ status: 'failed', updated: '2026-12-23T18:59:00Z', hooks: [{ ...hook, ...more }] }).members[0];
    expect(of({})).toMatchObject({ hook: { status: 'Failed', to: '2026-12-23T19:00:05.000Z', own: true } });
    expect(of({ waited: true })).toMatchObject({ hook: { status: 'Wait ended' } });
    // Nothing of an operation that is over still runs.
    expect(of({ phase: 'Running' })).toMatchObject({ hook: { status: 'Unknown' } });
  });

  it('names the revision whose manifest it lists, not the one that Helm deployed last', () => {
    const read = facts({ status: 'failed', objects: [{ kind: 'Service', name: 'web' }], history: [{ revision: 12, status: 'failed' }, { revision: 11, status: 'deployed' }] });
    expect(read.deployed?.number).toBe(11);
    expect(evidenceOf(read.members[0]!, read)).toBe('r12 · manifest');
  });

  it('gives each object an id of its own: by group, by namespace and for hooks of one name', () => {
    const objects = [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' }, { apiVersion: 'example.com/v1', kind: 'Deployment', name: 'web' }, { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', namespace: 'other' }];
    const hook = { kind: 'Job', name: 'load', events: ['pre-upgrade'] };
    const ids = facts({ objects, hooks: [hook, { ...hook, events: ['pre-install'] }, hook] }).members.map(item => item.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });

  it('counts what one release may not list', () => {
    expect(coverageLine(facts({ objects: [{ kind: 'Service', name: 'web' }], moreObjects: 112, moreHooks: 1, skipped: 2, manifestCut: true })))
      .toBe('1 listed · 1 hook not listed · 2 documents not identified · Truncated');
  });

  it('keeps only display fields and never promotes an older chart for an unreadable latest revision', () => {
    const read = facts({ manifest: 'excluded', config: { value: 'excluded' }, objects: [{ kind: 'Secret', name: 'keys', data: 'excluded' }], hooks: ['excluded'] });
    expect(read.members.map(item => item.ref)).toEqual([{ group: '', version: undefined, kind: 'Secret', name: 'keys', namespace: undefined }]);
    expect(JSON.stringify(read)).not.toContain('excluded');
    // A record that was not read is not a record without a chart.
    const pending = facts({ payload: 'pending', chart: '', updated: '' });
    expect(pending.head).toMatchObject({ status: 'Deployed', unread: 'The record is not read yet' });
    expect(pending.deployed?.number).toBe(12);
    expect(pending.revisions.missing).toEqual([]);
    expect(facts({ payload: 'denied', problem: 'You may not read this record.' }).head.unread).toBe('You may not read this record');
    const bad = facts({ status: 'unreadable', revision: 13 });
    expect(bad.head).toMatchObject({ number: 13, status: 'Unreadable' });
    expect(JSON.stringify([bad, rowsOf(record('payments', { status: 'unreadable' }))])).not.toMatch(/\bstore\b|2\.1\.0|1\.0\.1|2026-01-01/);
  });
});

// ---- The live state, as the backend judged it ----

const context = { connection, now, reading: { state: 'live', at: now } } as const;
type Answer = { readonly detail: Record<string, unknown>; readonly live: unknown };
const seen = ({ detail, live }: Answer, more: Partial<Parameters<typeof factsOf>[2]> = {}) => factsOf(rowOf(detail, { key: 'a' })!, detail, { ...context, live: known(live), ...more });
const named = (read: ReturnType<typeof seen>, name: string) => read.members.find(({ ref }) => `${ref.kind} ${ref.name}` === name)!;

describe('the live state', () => {
  it('tells a release that Helm calls deployed and that does not run, in the words of the health rule', () => {
    const read = seen(broken);
    expect(read.head.status).toBe('Deployed');
    expect(valueOf(read.health)).toMatchObject({ word: 'Degraded', ready: 0, desired: 1, title: 'Deployment pull-broken: ProgressDeadlineExceeded', since: '2026-12-23T19:11:09.000Z', failing: [named(read, 'Deployment pull-broken').id] });
    expect(valueOf(read.health)!.detail).toBe('Deployment pull-broken: ProgressDeadlineExceeded: ReplicaSet "pull-broken-85bf467577" has timed out progressing.');
    expect(coverageLine(read)).toBe('');
    expect(read.observedAt).toBe(new Date(broken.live.at).toISOString());
  });

  it('does not call ready replicas a success beside a rollout that stopped', () => {
    const { word, problem, title, detail } = valueOf(seen(checkout).health)!;
    expect({ word, problem, title }).toEqual({ word: 'Progressing', problem: true, title: 'Deployment checkout: ProgressDeadlineExceeded' });
    expect(detail).toMatch(/has timed out progressing\.$/);
  });

  it('keeps every way apart in which an object gives no answer', () => {
    const read = seen(mixed);
    const face = (name: string) => liveFace(named(read, name).live).label;
    expect({ config: face('ConfigMap checkout-cfg'), deployment: face('Deployment checkout'), rollout: face('Rollout checkout'), job: face('Job checkout-seed'), ingress: face('Ingress checkout'), secret: face('Secret checkout-keys'), claim: face('PersistentVolumeClaim checkout-data'), service: face('Service checkout') })
      .toEqual({ config: 'Missing', deployment: 'No access', rollout: 'Kind not served', job: 'Not found', ingress: 'No answer', secret: 'Deleting', claim: 'Other release', service: 'Present' });
    expect(read.health).toEqual({ state: 'denied', needs: 'get deployments.apps/checkout in shop' });
    expect(coverageLine(read)).toBe('1 missing · 1 no access · 2 unknown');
    expect(issueOf(named(read, 'PersistentVolumeClaim checkout-data'), now)?.text).toBe('Owned by shop/storefront');
  });

  it('takes the namespace of an object from the cluster, which knows its kind, and from no answer that knows it not', () => {
    const { objects } = storefront.live, wide = { ...objects[0]!, namespace: '' };
    const space = (first: object) => named(seen({ ...storefront, live: { ...storefront.live, objects: [first, ...objects.slice(1)] } } as unknown as Answer), `${objects[0]!.kind} ${objects[0]!.name}`).space;
    expect(space(objects[0]!)).toBe('shop');
    expect(['observed', 'absent', 'denied'].map(state => space({ ...wide, state }))).toEqual(['', '', '']);
    expect(['notServed', 'unknown', 'unauthenticated'].map(state => space({ ...wide, state }))).toEqual([undefined, undefined, undefined]);
  });

  it('expects nothing of a release that was uninstalled', () => {
    const read = seen(retired);
    expect(read.health.state).toBe('absent');
    expect(read.members.map(item => liveFace(item.live).label)).toEqual(['Not found', 'Not found', 'Not found']);
    expect(coverageLine(read)).toBe('');
  });

  it('calls a state old after another revision, after a lost watch and after a read that failed', () => {
    const newer = { ...checkout.detail, revision: 3 };
    for (const read of [seen({ detail: newer, live: checkout.live }), seen(checkout, { reading: { state: 'stale', since: now } }), seen(checkout, { live: { state: 'stale', value: checkout.live, since: '' } })]) {
      expect(read.health).toMatchObject({ state: 'stale', since: new Date(checkout.live.at).toISOString() });
      expect(named(read, 'Deployment checkout').live.state).toBe('stale');
    }
    expect(seen(checkout, { live: unknown('It took too long') }).health).toEqual({ state: 'unknown', reason: 'It took too long' });
    expect(seen(checkout, { live: known({ revision: 2 }) }).health.state).toBe('unknown');
  });

  it('never calls a judgment that it does not know ready, and names what nobody counts', () => {
    const judged = (health: unknown, notJudged: readonly string[] = []) => seen({ ...checkout, live: { ...checkout.live, health, notJudged } }).health;
    expect(judged({ state: 'known', value: { word: 'a-later-word', ready: 1, desired: 1 } }).state).toBe('unknown');
    expect(judged({ state: 'unknown', reason: 'Nothing here can judge what this release runs.' })).toEqual({ state: 'unknown', reason: 'Nothing here can judge what this release runs' });
    expect(valueOf(judged({ state: 'known', value: { word: 'missing', failing: ['apps/Deployment//checkout'] } }))!.title).toBe('Missing: Deployment checkout');
    expect(valueOf(judged({ state: 'known', value: { word: 'ready', ready: 1, desired: 1, failing: [] } }, ['apps/Deployment//checkout']))!.gaps).toContain('Pods not counted: Deployment checkout');
  });
});

describe('a comparison', () => {
  const release = { namespace: 'shop', name: 'checkout' };
  const [answer] = checkout.compare;
  it('shows typed fields and keeps no text of a place that is covered, also when the answer sends one', () => {
    const read = valueOf(comparisonOf(answer, release, 1, 2)!)!;
    expect(valueOf(read.objects!)!.listed[0]).toMatchObject({ ref: { kind: 'Deployment', group: 'apps', version: 'v1' }, places: [{ from: { text: 'registry.k8s.io/pause:3.10' }, to: { text: 'registry.invalid/missing:1' } }] });
    expect(valueOf(read.values)!.places).toEqual([{ path: 'image', change: 'added', from: undefined, to: { masked: true } }]);
    const leaky = { ...answer, values: { state: 'known', value: { fields: [{ path: 'token', change: 'differs', hidden: true, from: 'leak-1', to: 'leak-2' }], moreFields: 0 } } };
    expect(JSON.stringify(comparisonOf(leaky, release, 1, 2))).not.toContain('leak');
  });
  it('takes no answer about another release, other revisions or another object', () => {
    expect(comparisonOf(answer, release, 2, 1)).toBeUndefined();
    expect(comparisonOf(answer, { ...release, namespace: 'payments' }, 1, 2)).toBeUndefined();
    const deployment = { id: 'a', hook: false, ref: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'checkout' } };
    const text = checkout.manifests.find(item => item.kind === 'Deployment' && item.revision === 2);
    expect(valueOf(storedTextOf(text, release, 2, deployment)!)!.text).toContain('image: registry.invalid/missing:1');
    expect(storedTextOf(text, release, 1, deployment)).toBeUndefined();
    expect(storedTextOf(text, release, 2, { ...deployment, ref: { ...deployment.ref, namespace: 'other' } })).toBeUndefined();
  });
  it('asks by the names that the manifest uses, and never says a namespace that is not in it', () => {
    const host = record('payments');
    expect(valueToJSON(manifestOf(PLUGIN, host, 3, { id: 'a', hook: false, ref: { group: '', version: 'v1', kind: 'Service', name: 'web' } }).params!)).toEqual({ revision: 3, apiVersion: 'v1', kind: 'Service', name: 'web' });
    expect(compareOf(PLUGIN, host, 1, 3)).toMatchObject({ action: 'helm.release.compare', target: { route: { connection: connection.id }, reference: host.record.reference } });
  });
});

describe('a read', () => {
  it('keeps held rows while the host reads again or a read fails', () => {
    const held = rowsOf(record('payments'));
    for (const phase of ['loading', 'idle'] as const) {
      expect(snapshotOf({ ...ready, phase }, held, '')).toMatchObject({ rows: held, complete: false, state: { kind: 'ready' } });
      expect(snapshotOf({ ...ready, phase }, undefined, '').state.kind).toBe('loading');
    }
    expect(snapshotOf({ ...ready, phase: 'failed' }, held, '')).toMatchObject({ rows: held, state: { kind: 'failed' } });
  });

  it('withdraws held rows on denial and names the permission; only a complete empty read means that there is none', () => {
    const refused = snapshotOf({ ...ready, phase: 'denied' }, rowsOf(record('payments')), 'list secrets in payments');
    expect(refused).toMatchObject({ rows: [], state: { kind: 'denied', needs: 'list secrets in payments' } });
    expect(snapshotOf({ ...ready, coverage: 'partial' }, [], '').complete).toBe(false);
    expect(snapshotOf({ ...ready, truncated: 'limit' }, [], '').complete).toBe(false);
    expect(snapshotOf(ready, [], '')).toMatchObject({ complete: true, state: { kind: 'ready' } });
  });

  it('tells a cluster that went quiet from a list with gaps, and stays old until the next sound answer', () => {
    const held = rowsOf(record('payments'));
    const moments = { now, at: '2026-01-09T00:00:00Z', lost: undefined, live: true, needs: undefined };
    expect(readingOf(snapshotOf(ready, held, ''), moments)).toEqual({ state: 'live', at: now });
    const quiet = snapshotOf({ ...ready, coverage: 'unknown' }, held, '');
    expect(quiet).toMatchObject({ rows: held, partial: false, silent: true });
    expect(readingOf(quiet, { ...moments, lost: '2026-01-09T12:00:00Z' })).toEqual({ state: 'stale', since: '2026-01-09T12:00:00Z', trying: true });
    expect(readingOf(snapshotOf({ ...ready, phase: 'loading' }, held, ''), { ...moments, live: false, lost: '2026-01-09T12:00:00Z' }).state).toBe('stale');
    expect(snapshotOf({ ...ready, coverage: 'partial' }, held, '')).toMatchObject({ partial: true, silent: false });
    // A list that was read once does not know its gaps either, and nobody asks again for it.
    expect(snapshotOf({ ...ready, coverage: 'unknown', freshness: 'stale' }, held, '')).toMatchObject({ partial: true, silent: false });
  });
});
