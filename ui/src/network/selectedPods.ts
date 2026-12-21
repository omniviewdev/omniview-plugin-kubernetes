import { useBinding, type DataState, type GraphAnswers, type HostRecord, type PluginGraphBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { followsWalk, useSnapshotRefresh } from '../graphRefresh';

import type { NetworkRead } from './useNetworkRead';

// The Pods a Service or a NetworkPolicy selects, from the graph the host keeps: the page's own `neighbourhood` binding, one step down the `selects` relationship the plugin declares (`resourcers/relationships.go`: a Service's `spec.selector`, a NetworkPolicy's pod
// selector), with the Pods' phase and `podReady` facts and the first hop counted by `podReady`. The host follows it (a Pod made, deleted, relabelled or that became ready is a new answer) where it can; a window that is not followed says so in the section, and reads again
// on the page's Refresh and when the object changes. The plugin's backend reads no list of Pods for it.
//
// "Ready" is the Pod's Ready CONDITION (`podReady`), which readiness gates can hold false while every container is ready. A Pod that reports no condition has no fact: its readiness is unknown, never false, and a count of ready Pods is said only when every Pod's
// readiness is known.

/** The type of a Pod, as the plugin's catalog names it. */
const POD_TYPE = 'k8s:/pods';

/** The bound of a neighbourhood: the root and at most this many less one Pods. The old backend read held 1,000 (four pages of 250). */
const MAX_NODES = 250;

/** A part the credential may not list has no count: the page says so in words and draws no zero. */
export type Unreadable = { readonly state: 'forbidden' };

export type PodRow = {
  readonly name: string;
  /** The Pod's phase as the Pods table shows it (`Terminating` for a Pod that is being deleted), or empty when the history recorded none. */
  readonly phase: string;
  /** Whether the Pod's Ready condition is true; `undefined` while the Pod reports none: unknown, never false. */
  readonly ready: boolean | undefined;
};

export type SelectedPods =
  | Unreadable
  | {
      readonly state: 'ok';
      /** How many Pods the host counted, a lower bound when `truncated`. */
      readonly total: number;
      /** How many of them are ready, said only when every Pod's readiness is known and the answer is whole. */
      readonly ready: number | undefined;
      /** The total is a lower bound: a bound of the host stopped the count. */
      readonly truncated: boolean;
      /** The answer is not known to hold every Pod: the host's coverage is not complete, or a bound cut the walk. No count and no negative conclusion stand for it. */
      readonly incomplete: boolean;
      /** How many Pods the answer names (at most `MAX_NODES - 1`). The rows are the first of them, which are the first of what the host read and not of the cluster when this is under `total`. */
      readonly read: number;
      /** The host keeps the answer current. When it does not (a window it does not follow), the answer is what was read. */
      readonly followed: boolean;
      /** The host cut the walk (a bound of the neighbourhood), whether or not it gave a total of its own. */
      readonly cut: boolean;
      /** The host could not read it again: this is the last answer it gave. */
      readonly refreshFailed: boolean;
      /** The first Pods in name order: the counts are of all of them. */
      readonly items: readonly PodRow[];
    };

/** How many Pods are said in full before the rest are counted. */
export const SHOWN_PODS = 50;

type Neighbourhood = GraphAnswers['neighbourhood'];

const LOADING = { kind: 'loading' } as const;
const FAILED = { kind: 'failed' } as const;

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * How many of the Pods are ready, when that is known for every one of them: the host's count by `podReady` when its total is exact and no Pod falls under "no fact", else the Pods' own when the answer holds every one of them. Never a guess for a Pod that
 * reports no condition.
 */
function readyOf(answer: Neighbourhood, pods: readonly PodRow[], total: { readonly n: number; readonly atLeast: boolean }): number | undefined {
  const byReady = answer.counts?.byAttribute;
  if (byReady !== undefined && answer.counts?.total?.atLeast === false) {
    if (byReady.some((entry) => entry.value === undefined && (entry.count.atLeast || entry.count.n > 0))) {
      return undefined;
    }

    const entry = byReady.find((candidate) => candidate.value === true);
    return entry === undefined ? 0 : entry.count.atLeast ? undefined : entry.count.n;
  }

  return total.atLeast || pods.length !== total.n || pods.some((pod) => pod.ready === undefined) ? undefined : pods.filter((pod) => pod.ready === true).length;
}

/** What the host's answer says of the Pods around one object: the nodes one step down `selects`, and their count. */
export function selectedPodsOf(answer: Neighbourhood, state: Pick<DataState, 'freshness' | 'coverage'>): SelectedPods {
  const pods = answer.nodes
    .filter((node) => node.depth === 1 && node.stub === undefined && node.resource.reference.address.type === POD_TYPE)
    .map((node): PodRow => ({
      name: node.resource.reference.address.id,
      phase: textOf(node.attributes?.phase),
      ready: typeof node.attributes?.podReady === 'boolean' ? node.attributes.podReady : undefined,
    }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const counted = answer.counts?.total;
  const total = counted ?? { n: pods.length, atLeast: answer.truncation.truncated };
  const incomplete = total.atLeast || answer.truncation.truncated || state.coverage !== 'complete';
  return {
    state: 'ok',
    total: total.n,
    ready: incomplete ? undefined : readyOf(answer, pods, total),
    truncated: total.atLeast,
    incomplete,
    read: pods.length,
    cut: answer.truncation.truncated,
    followed: followsWalk(state),
    refreshFailed: false,
    items: pods.slice(0, SHOWN_PODS),
  };
}

function readOf(answer: Neighbourhood | undefined, state: DataState): NetworkRead<SelectedPods> {
  switch (state.phase) {
    case 'idle':
    case 'loading':
      // An answer the host holds while it reads again stays drawn.
      return answer === undefined ? LOADING : { kind: 'ready', value: selectedPodsOf(answer, state) };
    case 'ready':
      return answer === undefined ? FAILED : { kind: 'ready', value: selectedPodsOf(answer, state) };
    case 'denied':
      return { kind: 'ready', value: { state: 'forbidden' } };
    case 'not-found':
    case 'replaced':
    case 'failed':
    case 'unavailable':
      return FAILED;
  }
}

/** The host took the answer back: the person may not read it, or it holds no such object. */
const WITHDRAWN: readonly DataState['phase'][] = ['denied', 'not-found', 'replaced'];
/** The host could not read again what the page may read: it may work next time. */
const TRANSIENT: readonly DataState['phase'][] = ['failed', 'unavailable'];

type Held = { readonly identity: string; readonly value: Extract<SelectedPods, { state: 'ok' }> };

/**
 * The Pods the object of `record` selects. `selects` is false for an object that selects nothing (a Service with no selector: it is never every Pod): nothing is read and the read is `ready` with no value, which the section says in words. Nothing is read before the
 * page holds the object (`record`). A read the host could not repeat keeps the last answer, said to be one it could not refresh.
 */
export function useSelectedPods(
  plugin: string,
  record: HostRecord | undefined,
  selects: boolean,
  onRefresh?: (listener: () => void) => () => void,
): { readonly read: NetworkRead<SelectedPods | undefined>; readonly retry: () => void } {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<Extract<PluginGraphBinding, { readonly read: 'neighbourhood' }> | undefined>(
    () => (route === undefined || reference === undefined || !selects
      ? undefined
      : { source: 'graph', read: 'neighbourhood', request: { target: { pluginID: plugin, route, reference }, up: 0, down: 1, relationships: ['selects'], attributes: ['phase', 'podReady'], counts: true, countBy: 'podReady', maxNodes: MAX_NODES } }),
    [plugin, route, reference, selects],
  );
  const { data, state, refresh } = useBinding(binding);
  const { run, rejected } = useSnapshotRefresh({ refresh, followed: binding === undefined || followsWalk(state), revision: record?.record.sourceRevision, onRefresh, answer: data });
  const identity = JSON.stringify([reference?.address, reference?.incarnation]);
  const fresh = useMemo<NetworkRead<SelectedPods>>(() => readOf(data, state), [data, state]);
  const [held, setHeld] = useState<Held | undefined>(undefined);
  if (fresh.kind === 'ready' && fresh.value.state === 'ok' && state.phase === 'ready' && (held?.identity !== identity || held.value !== fresh.value)) {
    setHeld({ identity, value: fresh.value });
  }

  // The host withdrew the answer or denied it: the rows it gave are not the page's to keep, and no later failure brings them back.
  if (held !== undefined && WITHDRAWN.includes(state.phase)) {
    setHeld(undefined);
  }

  const read = useMemo<NetworkRead<SelectedPods | undefined>>(() => {
    if (!selects) {
      return { kind: 'ready', value: undefined };
    }

    // Only a failure of a read the page was authorized for (the host's `failed` and `unavailable`) keeps the last answer, said to be one that could not be refreshed.
    if (fresh.kind === 'failed' && held?.identity === identity && TRANSIENT.includes(state.phase)) {
      return { kind: 'ready', value: { ...held.value, followed: false, refreshFailed: true } };
    }

    if (rejected && fresh.kind === 'ready' && fresh.value.state === 'ok') {
      return { kind: 'ready', value: { ...fresh.value, followed: false, refreshFailed: true } };
    }

    return fresh;
  }, [selects, fresh, held, identity, state.phase, rejected]);
  return { read, retry: run };
}
