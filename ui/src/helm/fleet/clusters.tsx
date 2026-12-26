import type { ConnectionsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useHeld } from '../held';
import { homeIn, useChosenConnection, useClusterIdentity, useServerVersion } from '../host';
import { follows, listOf, plainOf, projection, releasesOf } from '../releases';
import { snapshotOf, useAllowed, useNow } from '../source';

import { clustersOf, mayKeep, type Cluster, type Kept, type Reading } from './rows';

// The releases of every connected cluster. A page of all clusters never connects one: it reads those that are connected already, and a person connects the others.
// Each cluster is read by the plain list of its releases, which follows no workload. Its one watch in the backend is that of the list of the cluster. Where this window has the list with the health open, that one is read instead.

/** The last rows of each cluster that this window read. They are in the memory of the window alone, and go when the login or the right to them does. */
const kept = new Map<string, Kept>();
/** What each listed connection was last listed to reach: the cluster and the user of its context. */
const reached = new Map<string, string>();
let watched: { readonly connections: ConnectionsHostV1; readonly stop: () => void } | undefined;
/** Drops what was kept of a cluster with the login or the right to it, also while no page of all clusters is open. It listens to the window's own list and asks nothing. */
function watchLogins(connections: ConnectionsHostV1) {
  const drop = () => {
    const { connections: listed, loaded, failed } = connections.getSnapshot(), keys = new Set<string>();
    for (const connection of listed) {
      const { key, labels } = connection, target = JSON.stringify([labels['kubeconfig.cluster'], labels['kubeconfig.user']]);
      keys.add(key);
      if (!mayKeep(connection) || (reached.has(key) && reached.get(key) !== target)) kept.delete(key);
      reached.set(key, target);
    }
    // An id comes back with the same path and context name, whatever it then points at.
    if (loaded && !failed) for (const key of kept.keys()) if (!keys.has(key)) kept.delete(key);
  };
  drop();
  if (watched?.connections === connections) return;
  watched?.stop();
  watched = { connections, stop: connections.subscribe(drop) };
}
export const forgetClusters = () => { kept.clear(); reached.clear(); watched?.stop(); watched = undefined; };

const none: readonly string[] = [];
const unread: Reading = { state: 'reading', rows: [] };
type Tell = (id: string, reading: Reading) => void;
const Reader = memo(function Reader({ plugin, id, turn, tell }: { readonly plugin: string; readonly id: string; /** How often a person asked for a new login. */ readonly turn: number; readonly tell: Tell }): ReactNode {
  const list = useMemo(() => listOf(plugin, id, none), [plugin, id]), plain = useMemo(() => plainOf(plugin, id), [plugin, id]);
  const held = useHeld(list), kube = useServerVersion(plugin, id), who = useClusterIdentity(plugin, id), identity = 'id' in who ? who.id : undefined, identified = who.state === 'loading' ? undefined : who.state === 'current', home = homeIn(useChosenConnection(plugin, id).chosen);
  const { records, state, binding, refresh } = useAllowed(held ?? plain, useMemo(() => home ? [home] : none, [home]), projection, 'there');
  const rows = useMemo(() => binding && records ? releasesOf(records, binding) : undefined, [binding, records]);
  const reading = useMemo((): Reading => {
    const [namespaces] = binding?.scope ?? [], only = namespaces?.match === 'oneOf' ? namespaces.values.join(', ') : undefined;
    const { state: { kind, ...told }, rows: shown, partial, silent } = snapshotOf(state, rows, `list secrets in ${only ?? 'every namespace'}`);
    const at = shown.find(row => row.quiet)?.quiet, read = state.asOf ? new Date(state.asOf).toISOString() : undefined;
    const why = 'needs' in told ? `Needs ${told.needs}` : 'message' in told ? told.message : undefined;
    const base = { rows: shown, at: at ?? read, why, only, partial: partial || state.truncated !== undefined, kube, identity, identified };
    if (kind === 'denied') return { ...base, state: 'denied' };
    if ('login' in told && told.login) return { ...base, state: 'denied', login: true };
    if (kind === 'failed') return { ...base, state: shown.length ? 'stale' : 'failed' };
    if (kind === 'loading' || state.phase !== 'ready') return { ...base, state: read !== undefined && state.freshness === 'stale' ? 'stale' : 'reading' }; // Nobody waits in vain before the first answer: the host says when none will come.
    return { ...base, state: silent || at || state.freshness === 'stale' ? 'stale' : binding && follows(binding) && state.freshness === 'live' ? 'live' : 'read' };
  }, [binding, rows, state, kube, identity, identified]);
  const read = useRef(refresh);
  useEffect(() => { read.current = refresh; }, [refresh]);
  useEffect(() => { if (turn) void read.current().catch(() => undefined); }, [turn]);
  useEffect(() => { tell(id, reading); }, [tell, id, reading]);
  // A cluster that comes back is read again. Until then its rows are the kept ones, with their age.
  useEffect(() => () => { tell(id, unread); }, [tell, id]);
  return null;
});

/** Clusters that answer at the same time are told together: each answer orders all rows again. */
const TOGETHER = 100;
function useReadings() {
  const [readings, set] = useState<ReadonlyMap<string, Reading>>(() => new Map());
  const waiting = useRef(new Map<string, Reading>()), timer = useRef<number>(undefined);
  const tell = useCallback<Tell>((id, reading) => {
    waiting.current.set(id, reading);
    timer.current ??= window.setTimeout(() => {
      const told = waiting.current;
      waiting.current = new Map();
      timer.current = undefined;
      for (const [cluster, { state, rows, at, identity, identified }] of told) {
        if (state === 'live' || state === 'read') kept.set(cluster, { rows, at: at ?? new Date().toISOString(), identity, identified });
        else if (state === 'denied') kept.delete(cluster);
      }
      set(last => new Map([...last, ...told]));
    }, TOGETHER);
  }, []);
  useEffect(() => () => { window.clearTimeout(timer.current); timer.current = undefined; }, []);
  return { readings, tell };
}

export type Fleet = {
  readonly clusters: readonly Cluster[]; readonly now: string;
  /** The list of the connections itself: not there yet, or not readable. */
  readonly state: 'reading' | 'failed' | 'ready';
  readonly connect: ConnectionsHostV1['connect']; readonly refresh: () => void;
  /** Has to be on the page: it reads the clusters. */
  readonly readers: ReactNode;
};
export function useFleet(plugin: string, connections: ConnectionsHostV1): Fleet {
  const view = useSyncExternalStore(connections.subscribe, connections.getSnapshot), now = useNow();
  const { readings, tell } = useReadings(), [turns, setTurns] = useState<Readonly<Record<string, number>>>({});
  useEffect(() => { watchLogins(connections); }, [connections]);
  const clusters = useMemo(() => clustersOf(view.connections, readings, kept), [view.connections, readings]);
  return {
    clusters, now, state: view.connections.length ? 'ready' : !view.loaded ? 'reading' : view.failed ? 'failed' : 'ready',
    // A cluster can refuse the login while its connection stands. Then it is read again with what a new login gave.
    connect: async key => {
      const answer = await connections.connect(key);
      if (readings.get(key)?.login) setTurns(last => ({ ...last, [key]: (last[key] ?? 0) + 1 }));
      return answer;
    }, refresh: () => { void connections.refresh(); },
    readers: view.connections.filter(({ state }) => state === 'connected').map(({ key }) => <Reader key={key} plugin={plugin} id={key} turn={turns[key] ?? 0} tell={tell} />),
  };
}
