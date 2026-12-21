import { useBinding, type DataState, type GraphAnswers, type HostRecord, type PluginGraphBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo } from 'react';

import type { NetworkRead } from './useNetworkRead';

// The Pods a Service or a NetworkPolicy selects, from the graph the host keeps: the page's own `neighbourhood` binding, one step down the `selects` relationship the plugin declares (`resourcers/relationships.go`: a Service's `spec.selector`, a NetworkPolicy's pod
// selector), with the Pods' phase and readiness as the facts the history records of a Pod and the count of the first hop by `ready`. The host follows it (a Pod made, deleted, relabelled or that became ready is a new answer), so no timer and no signal of the plugin's asks
// again; a window that is not followed (`freshness` is not `live`) says so in the section. The plugin's backend reads no list of Pods for it.

/** The type of a Pod, as the plugin's catalog names it. */
const POD_TYPE = 'k8s:/pods';

/** How many Pods the host's answer holds: the bound of a neighbourhood. */
const MAX_NODES = 250;

/** A part the credential may not list has no count: the page says so in words and draws no zero. */
export type Unreadable = { readonly state: 'forbidden' };

export type PodRow = {
  readonly name: string;
  /** The Pod's phase as the Pods table shows it (`Terminating` for a Pod that is being deleted), or empty when the history recorded none. */
  readonly phase: string;
  /** Whether every regular container is ready; `undefined` while the Pod reports no container status. */
  readonly ready: boolean | undefined;
};

export type SelectedPods =
  | Unreadable
  | {
      readonly state: 'ok';
      readonly total: number;
      /** How many of them are ready, when the host counted them by that fact or the answer holds every one of them. */
      readonly ready: number | undefined;
      /** The total is a lower bound: a bound of the host stopped the walk, or the answer is not the whole of what it reads. */
      readonly truncated: boolean;
      /** The host keeps the answer current. When it does not (a window it does not follow), the answer is what was read. */
      readonly followed: boolean;
      /** The first Pods in name order: the counts are of all of them. */
      readonly items: readonly PodRow[];
    };

/** How many Pods are said in full before the rest are counted. */
export const SHOWN_PODS = 50;

type Neighbourhood = GraphAnswers['neighbourhood'];

const LOADING = { kind: 'loading' } as const;
const FAILED = { kind: 'failed' } as const;

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** How many of the Pods are ready: the host's count by `ready` when its total is exact, else the Pods' own when the answer holds every one of them, else not known. */
function readyOf(answer: Neighbourhood, pods: readonly PodRow[], total: { readonly n: number; readonly atLeast: boolean }): number | undefined {
  const byReady = answer.counts?.byAttribute;
  if (byReady !== undefined && answer.counts?.total?.atLeast === false) {
    const entry = byReady.find((candidate) => candidate.value === true);
    return entry === undefined ? 0 : entry.count.atLeast ? undefined : entry.count.n;
  }

  return total.atLeast || pods.length !== total.n ? undefined : pods.filter((pod) => pod.ready === true).length;
}

/**
 * What the host's answer says of the Pods around one object: the nodes one step down `selects`, and their count. The count is the host's (`counts.total`, which a bound of the walk can make a lower bound) when it has one, and the nodes' own otherwise.
 * A count by `ready` is the host's too; without it the ready Pods are counted only when the answer holds every Pod.
 */
export function selectedPodsOf(answer: Neighbourhood, state: Pick<DataState, 'freshness' | 'coverage'>): SelectedPods {
  const pods = answer.nodes
    .filter((node) => node.depth === 1 && node.stub === undefined && node.resource.reference.address.type === POD_TYPE)
    .map((node): PodRow => ({
      name: node.resource.reference.address.id,
      phase: textOf(node.attributes?.phase),
      ready: typeof node.attributes?.ready === 'boolean' ? node.attributes.ready : undefined,
    }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const counted = answer.counts?.total;
  const total = counted === undefined ? { n: pods.length, atLeast: answer.truncation.truncated } : counted;
  return {
    state: 'ok',
    total: total.n,
    ready: readyOf(answer, pods, total),
    truncated: total.atLeast || state.coverage !== 'complete',
    followed: state.freshness === 'live',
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
    case 'failed':
    case 'unavailable':
    case 'not-found':
    case 'replaced':
      return FAILED;
  }
}

/**
 * The Pods the object of `record` selects. `selects` is false for an object that selects nothing (a Service with no selector: it is never every Pod): nothing is read and the read is `ready` with no value, which the section says in words. Nothing is read before the
 * page holds the object (`record`).
 */
export function useSelectedPods(plugin: string, record: HostRecord | undefined, selects: boolean): { readonly read: NetworkRead<SelectedPods | undefined>; readonly retry: () => void } {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<Extract<PluginGraphBinding, { readonly read: 'neighbourhood' }> | undefined>(
    () => (route === undefined || reference === undefined || !selects
      ? undefined
      : { source: 'graph', read: 'neighbourhood', request: { target: { pluginID: plugin, route, reference }, up: 0, down: 1, relationships: ['selects'], attributes: ['phase', 'ready'], counts: true, countBy: 'ready', maxNodes: MAX_NODES } }),
    [plugin, route, reference, selects],
  );
  const { data, state, refresh } = useBinding(binding);
  const read = useMemo<NetworkRead<SelectedPods | undefined>>(() => (selects ? readOf(data, state) : { kind: 'ready', value: undefined }), [selects, data, state]);
  const retry = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return { read, retry };
}
