import { describe, expect, it, vi } from 'vitest';

import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from '../sidebar/scope';

import type { PodRow } from './pods/row';
import { connectionSentence, kindFilterListSource, kindListSource } from './source';
import { connectionState, readKindState, stateFailure, type KindFailure as PodsFailure, type KindState as PodsState } from './state';
import type { KindReadView, KindView } from './useKindRows';

type PodsView = KindView<PodRow>;

/** The mapping for the Pods list: the words of a failure name the kind in the plural. The view read every namespace here; the tests that name the namespaces say what the view read. */
const podsListSource = (pods: PodsView) => kindListSource(pods, 'Pods');

// A view as `useKindRows` hands it over; only what the mapping reads is real.
function view(over: Partial<PodsView> & { readonly state: PodsState }): PodsView {
  return {
    failure: undefined,
    rows: [],
    loaded: 0,
    complete: false,
    count: { kind: 'unknown', loaded: '0' },
    live: false,
    refreshing: false,
    namespaced: true,
    read: ALL_NAMESPACES,
    connect: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...over,
  };
}

describe('kindListSource: the rows and what the page asks of them pass through', () => {
  it('hands over the rows, whether the set is complete, whether a refresh runs, and the user\'s Refresh', () => {
    const refresh = vi.fn(async () => undefined);
    const rows = [{ key: 'a' }] as unknown as PodsView['rows'];
    const source = podsListSource(view({ state: { kind: 'loaded' }, rows, complete: true, refreshing: true, refresh }));
    expect(source.rows).toBe(rows);
    expect(source.complete).toBe(true);
    expect(source.refreshing).toBe(true);
    expect(source.refresh).toBe(refresh);
  });
});

describe('kindListSource: the state of the connection and the read, as the page words it', () => {
  it.each<PodsState>([{ kind: 'connecting' }, { kind: 'disconnected' }, { kind: 'loading' }])('is loading while the state is $kind (a connection is started by the page itself, so there is nothing to wait on but the answer)', (state) => {
    expect(podsListSource(view({ state })).state).toEqual({ kind: 'loading' });
  });

  it('is ready with rows, and ready with the whole set empty', () => {
    expect(podsListSource(view({ state: { kind: 'loaded' } })).state).toEqual({ kind: 'ready' });
    expect(podsListSource(view({ state: { kind: 'empty' }, complete: true })).state).toEqual({ kind: 'ready' });
  });

  it('is failed with the runtime\'s own words and a Retry that asks the view again, for a failure the connection can recover from', () => {
    const retry = vi.fn(async () => undefined);
    const { state } = podsListSource(view({ state: { kind: 'unreachable', message: 'dial tcp: i/o timeout' }, retry }));
    expect(state).toMatchObject({ kind: 'failed', message: 'dial tcp: i/o timeout' });
    if (state.kind !== 'failed') {
      throw new Error('failed expected');
    }

    state.retry?.();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  // The runtime knows a start that failed for a reason of its own by its phase alone, and gives the sentence of the plugin with it.
  it('says why a connection did not start, with a Retry', () => {
    const state = connectionState('error', 'kubelogin not found.');
    if (state === undefined) {
      throw new Error('a state expected');
    }

    expect(podsListSource(view({ state })).state).toEqual({ kind: 'failed', message: 'kubelogin not found.', retry: expect.any(Function) });
  });

  it.each<[PodsState, string]>([
    [{ kind: 'needs-sign-in' }, 'The connection needs you to sign in.'],
    [{ kind: 'unreachable' }, 'The cluster did not answer.'],
    [{ kind: 'failed' }, 'Pods could not be read.'],
  ])('says in its own words what %j means when the runtime gave none', (state, message) => {
    expect(podsListSource(view({ state })).state).toMatchObject({ kind: 'failed', message });
  });

  it('offers no Retry where asking again cannot help: a cluster that serves no Pods, a connection that is gone', () => {
    const unsupported = podsListSource(view({ state: { kind: 'unsupported' } })).state;
    const gone = podsListSource(view({ state: { kind: 'not-found', message: 'No such connection.' } })).state;
    expect(unsupported).toEqual({ kind: 'failed', message: 'This cluster does not serve Pods.' });
    expect(gone).toEqual({ kind: 'failed', message: 'No such connection.' });
  });

  it('keeps the failure that came after rows as a failed state, so the page can keep the rows and not call a refresh an update', () => {
    const failure: PodsFailure = { kind: 'unreachable', message: 'Lost the cluster.' };
    const { state } = podsListSource(view({ state: { kind: 'loaded' }, failure, rows: [{ key: 'a' }] as unknown as PodsView['rows'] }));
    expect(state).toMatchObject({ kind: 'failed', message: 'Lost the cluster.' });
  });
});

describe('kindListSource: the words of a failure name the kind the page lists', () => {
  it('says the plural it is given, where the words name the kind and nowhere else', () => {
    const deployments = (state: PodsState) => kindListSource(view({ state }), 'Deployments').state;

    expect(deployments({ kind: 'denied' })).toMatchObject({ message: 'You do not have permission to list Deployments in all namespaces.' });
    expect(deployments({ kind: 'failed' })).toMatchObject({ message: 'Deployments could not be read.' });
    expect(deployments({ kind: 'unsupported' })).toEqual({ kind: 'failed', message: 'This cluster does not serve Deployments.' });
    expect(deployments({ kind: 'unreachable' })).toMatchObject({ message: 'The cluster did not answer.' });
  });
});

// A list the user may not read (the host answered FORBIDDEN, which is a 403). Asking again cannot change that, so the page offers no Retry (the contract draws a Retry only when the source gives one), and the
// words are the plugin's own: the runtime's text for a refusal is a fixed one ("The operation could not be completed.") that says nothing, and the page does not put what came over the wire on the screen.
describe('kindListSource: a list the user may not read', () => {
  const refused = (over: Partial<PodsView> = {}, plural = 'Pods') =>
    kindListSource(view({ state: { kind: 'denied', message: 'The operation could not be completed.' }, ...over }), plural).state;

  it('says that the user may not list the kind, in every namespace, and offers no Retry', () => {
    const state = refused();

    expect(state).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in all namespaces.' });
    expect(state).not.toHaveProperty('retry');
  });

  it('never shows the words the runtime gave: not a message of the connection\'s, not the host\'s fixed text, not what a server wrote', () => {
    for (const message of ['The operation could not be completed.', 'pods is forbidden: User "system:anonymous" cannot list resource "pods"', undefined]) {
      expect(refused({ state: { kind: 'denied', message } })).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in all namespaces.' });
    }
  });

  it('names the kind it is given, in the plural', () => {
    expect(refused({}, 'Roles')).toEqual({ kind: 'failed', message: 'You do not have permission to list Roles in all namespaces.' });
    expect(refused({}, 'NetworkPolicies')).toEqual({ kind: 'failed', message: 'You do not have permission to list NetworkPolicies in all namespaces.' });
  });

  it('says this cluster for a kind that lives in no namespace: there is no namespace to name', () => {
    expect(refused({ namespaced: false }, 'Nodes')).toEqual({ kind: 'failed', message: 'You do not have permission to list Nodes in this cluster.' });
    expect(refused({ namespaced: false }, 'ClusterRoles')).toEqual({ kind: 'failed', message: 'You do not have permission to list ClusterRoles in this cluster.' });
  });

  it('says this cluster when the catalog has not said whether the kind is namespaced: true of either', () => {
    expect(refused({ namespaced: undefined })).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in this cluster.' });
  });

  it('names the namespace of a namespaced kind that the view read in one', () => {
    expect(refused({ read: { kind: 'oneOf', namespaces: ['checkout'] } })).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in the namespace checkout.' });
  });

  it('names two namespaces with "and", and more with commas and a last "and", sorted', () => {
    expect(refused({ read: { kind: 'oneOf', namespaces: ['dev', 'checkout'] } })).toMatchObject({ message: 'You do not have permission to list Pods in the namespaces checkout and dev.' });
    expect(refused({ read: { kind: 'oneOf', namespaces: ['c', 'a', 'b'] } })).toMatchObject({ message: 'You do not have permission to list Pods in the namespaces a, b and c.' });
  });

  it('is the same when the refusal came after rows were shown: the failure kept beside them has no Retry and the same words', () => {
    const failure: PodsFailure = { kind: 'denied', message: 'The operation could not be completed.' };
    const state = podsListSource(view({ state: { kind: 'loaded' }, failure, rows: [{ key: 'a' }] as unknown as PodsView['rows'] })).state;

    expect(state).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in all namespaces.' });
    expect(state).not.toHaveProperty('retry');
  });

  // What the words of a refusal name is what the view says it read (`KindView.read`): the namespaces chosen, the namespaces a page fell back to when it was refused every namespace, or every namespace while the page reads them all to keep the rows of a few.
  // The page that read them knows; the words do not work it out again from what was chosen.
  describe('the namespaces the view says it read', () => {
    const refusedReading = (read: NamespaceScope, over: Partial<PodsView> = {}) => kindListSource(view({ state: { kind: 'denied' }, read, ...over }), 'Pods').state;

    it('names all nine of the namespaces a page fell back to, and not every namespace: that is the read that was refused now', () => {
      const nine = Array.from({ length: MAX_NAMESPACE_READS + 1 }, (_, index) => String.fromCharCode(97 + index));

      expect(refusedReading({ kind: 'oneOf', namespaces: nine })).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in the namespaces a, b, c, d, e, f, g, h and i.' });
    });

    it('says every namespace when that is what the view read', () => {
      expect(refusedReading(ALL_NAMESPACES)).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in all namespaces.' });
    });

    it('says this cluster for a kind that lives in no namespace, whatever the view says it read', () => {
      expect(refusedReading({ kind: 'oneOf', namespaces: ['dev'] }, { namespaced: false })).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in this cluster.' });
    });
  });

  it('does not take Retry from the other failures: a cluster that did not answer is still asked again', () => {
    const retry = vi.fn(async () => undefined);
    const state = podsListSource(view({ state: { kind: 'unreachable' }, retry })).state;

    expect(state).toHaveProperty('retry');
    expect(podsListSource(view({ state: { kind: 'failed' } })).state).toHaveProperty('retry');
    expect(podsListSource(view({ state: { kind: 'needs-sign-in' } })).state).toHaveProperty('retry');
  });
});

// The pages that read the connection without listing a kind (the cluster overview) say the same words for the states a connection can be in: they take them from here, so a list and the overview never say two things.
describe('connectionSentence: what a connection that is not ready says when the runtime gave no words', () => {
  it.each<['needs-sign-in' | 'unreachable' | 'not-found']>([['needs-sign-in'], ['unreachable'], ['not-found']])('is what the list says for %s', (kind) => {
    expect(podsListSource(view({ state: { kind } })).state).toMatchObject({ kind: 'failed', message: connectionSentence(kind) });
  });

  it('is the words of the connection, not of a kind: none of them names the Pods', () => {
    for (const kind of ['needs-sign-in', 'unreachable', 'not-found'] as const) {
      expect(connectionSentence(kind)).not.toMatch(/Pods/);
    }
  });
});

describe('kindFilterListSource: evidence failures', () => {
  const retained = view({
    state: { kind: 'loading' },
    rows: [{ key: 'retained' }] as unknown as PodsView['rows'],
    complete: true,
    refreshing: true,
  });
  const stale: KindReadView<PodRow>['filtering'] = {
    contextKey: 'bound', access: 'stale', received: 'snapshot', enumeration: 'unknown',
  };

  it.each([0, 1])('carries a binding trace through the filtered list with %i retained rows', (rows) => {
    const traceId = '1234567890abcdef1234567890abcdef';
    const error = { code: 'sourceViewSyncFailed', message: 'private backend details', traceId };
    const failure = stateFailure({ phase: 'failed', freshness: 'stale', coverage: 'unknown', source: { owner: 'sessions', key: 'test' }, error });
    const result = readKindState({
      phase: 'connected', message: undefined, catalog: { loaded: true, offersType: true, error: undefined },
      read: { failure }, rows, complete: false,
    });
    const filtering = rows ? stale : { ...stale, access: 'unavailable', received: 'none' } as const;
    const source = kindFilterListSource({ ...retained, ...result, filtering }, 'Pods');
    expect(source.state).toMatchObject({ kind: 'failed', traceId, retry: expect.any(Function) });
    expect(JSON.stringify(source.state)).not.toContain('private');
  });

  it('gives the last rows of a stale reply, never as complete, and keeps a failure beside them with its Retry', async () => {
    const retry = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);
    const source = kindFilterListSource({ ...retained, state: { kind: 'loaded' }, failure: { kind: 'unreachable' }, filtering: { ...stale, enumeration: 'exhausted' }, retry, refresh }, 'Pods');
    // The view says refreshing (the runtime does while the feed opens again), and a stale list is not one being refreshed: the page would hold its Refresh for it.
    expect(retained.refreshing).toBe(true);
    expect(source).toMatchObject({ rows: retained.rows, complete: false, refreshing: false });
    expect(source.state).toMatchObject({ kind: 'failed', message: 'The cluster did not answer.' });
    if (source.state.kind !== 'failed') throw new Error('failed expected');
    source.state.retry?.();
    await source.refresh();
    expect(retry).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('is ready beside the last rows of a stale reply when nothing failed, and Refresh reads the source again', async () => {
    const refresh = vi.fn(async () => undefined);
    const source = kindFilterListSource({ ...retained, state: { kind: 'loaded' }, filtering: stale, refresh }, 'Pods');
    expect(source).toMatchObject({ state: { kind: 'ready' }, rows: retained.rows, complete: false });
    await source.refresh();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('says refreshing only for a readable list, so that a stale one, with the source opening, never holds the page\'s Refresh', () => {
    const opening = { ...retained, state: { kind: 'loaded' } as const };
    expect(kindFilterListSource({ ...opening, filtering: { ...stale, access: 'readable', enumeration: 'exhausted' } }, 'Pods').refreshing).toBe(true);
    expect(kindFilterListSource({ ...opening, filtering: stale }, 'Pods').refreshing).toBe(false);
    expect(kindFilterListSource({ ...opening, filtering: { ...stale, received: 'none' } }, 'Pods').refreshing).toBe(false);
  });

  it('gives no rows for a stale reply that holds none: it is loading while they are on their way, and a failure only when there is one', () => {
    const none = { ...stale, received: 'none' } as const;
    expect(kindFilterListSource({ ...retained, filtering: none }, 'Pods')).toMatchObject({ state: { kind: 'loading' }, rows: [], complete: false, refreshing: false });
    expect(kindFilterListSource({ ...retained, state: { kind: 'unreachable' }, filtering: none }, 'Pods').state).toMatchObject({ kind: 'failed', message: 'The cluster did not answer.' });
  });

  it('gives an empty stale reply as a ready list with no rows, for the page to keep as its empty state, and a failed read with no rows as the failure: an empty reply never hides one', () => {
    const empty = { ...retained, rows: [] as unknown as PodsView['rows'], complete: true, refreshing: true };
    expect(kindFilterListSource({ ...empty, state: { kind: 'empty' }, filtering: stale }, 'Pods')).toMatchObject({ state: { kind: 'ready' }, rows: [], complete: false, refreshing: false });
    // A view with no rows has its failure as its state (`readKindState`), so `stateOf` never meets an empty set that failed.
    const retry = vi.fn(async () => undefined);
    const failed = kindFilterListSource({ ...empty, state: { kind: 'unreachable' }, filtering: stale, retry }, 'Pods');
    expect(failed.rows).toEqual([]);
    expect(failed.state).toMatchObject({ kind: 'failed', message: 'The cluster did not answer.' });
  });

  it('keeps withholding the rows of a refusal and of a connection that is gone', () => {
    for (const access of ['denied', 'unavailable'] as const) {
      const refused = kindFilterListSource({ ...retained, state: { kind: 'loaded' }, filtering: { ...stale, access } }, 'Pods');
      expect(refused).toMatchObject({ rows: [], complete: false, refreshing: false });
    }
  });

  it('explains an unverified digest and offers recovery only when the digest can be retried', () => {
    const filtering = { ...stale, access: 'unavailable', received: 'none' } as const;
    const unavailable = kindFilterListSource({ ...retained, filtering, identityFailure: 'unavailable' }, 'Pods');
    expect(unavailable.state).toEqual({ kind: 'failed', message: 'The data scope for Pods could not be verified.' });
    expect(unavailable).toMatchObject({ rows: [], complete: false });

    const retry = vi.fn(async () => undefined);
    const recoverable = kindFilterListSource({ ...retained, filtering, retry, identityFailure: 'retry' }, 'Pods');
    if (recoverable.state.kind !== 'failed') throw new Error('failed expected');
    recoverable.state.retry?.();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('shows a pending connection as loading, but not a removed connection', () => {
    const filtering = { ...stale, access: 'unavailable', received: 'none' } as const;
    const pending = kindFilterListSource({ ...retained, state: { kind: 'connecting' }, filtering }, 'Pods');
    expect(pending.state).toEqual({ kind: 'loading' });
    const lost = kindFilterListSource({ ...retained, state: { kind: 'not-found' }, filtering }, 'Pods');
    expect(lost.state).toEqual({ kind: 'failed', message: 'This connection no longer exists.' });
    expect(lost).toMatchObject({ rows: [], complete: false });
  });
});
