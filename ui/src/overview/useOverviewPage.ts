import type { ContextV1, DetailPageViewV1, DetailSource, DetailState } from '@omniviewdev/runtime/ui/pages/v1';
import { useConnectionMetadata, useConnectionReadiness } from '@omniviewdev/runtime/ui/v2';
import { createElement, useEffect, useMemo, useState } from 'react';

import { connectionFace, namespacesControl, NO_CONNECTIONS_TEXT, useChosenConnection } from '../connection';
import { clusterOverviewFacts, clusterPlacement, nodeCountOf } from '../extensions/connection';
import { cronJobDefinition } from '../kinds/cronjobs/definition';
import { daemonSetDefinition } from '../kinds/daemonsets/definition';
import type { KindRow } from '../kinds/definition';
import { deploymentDefinition } from '../kinds/deployments/definition';
import { jobDefinition } from '../kinds/jobs/definition';
import { namespaceDefinition } from '../kinds/namespaces/definition';
import { nodeDefinition } from '../kinds/nodes/definition';
import { nodeIsReady, type NodeRow } from '../kinds/nodes/row';
import { persistentVolumeClaimDefinition } from '../kinds/persistentvolumeclaims/definition';
import { podDefinition } from '../kinds/pods/definition';
import { statefulSetDefinition } from '../kinds/statefulsets/definition';
import { settled, useKindRows, type KindView } from '../kinds/useKindRows';
import { useClusterUsage } from '../metrics/cluster';
import { CURRENT_WORDS, UNREAD } from '../metrics/words';
import { ALL_NAMESPACES, scopeKey } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';

import { claimRule, daemonSetRule, jobRule, nodeRule, podRule, workloadRule, type Rule } from '../kinds/verdicts';
import { failingOf, nextStuck, observe, type KindWords, type Observation } from './assess';
import { readFacts } from './facts';
import { overviewModel, type ClusterRow } from './model';
import { podStatesOf, stateCounts } from './podStates';
import { pageState } from './state';
import { useNow } from './useNow';
import { overviewView } from './view';
import { useRecentWarnings } from './warnings';
import { WhileOnSection } from './WhileOnSection';

// The overview's one data hook (the contribution contract's `usePage` of an overview page): which connection it reads, the kinds it reads, the connection's facts, and the state it hands the host. The host calls it
// inside the page's own error boundary and draws what it returns: the lane's face, and the source of the page, which is the connection's state and, while the connection is ready, the view.
//
// It reads through the fenced hooks and nothing else (`kinds/README.md`, rule 2). Each kind is `useKindRows`, the hook the lists read with: the catalog, the resolved target, then the collection of its source view, live when
// the type advertises it, with a first page of 256 beside it that is shown until the collection completes. The runtime has no hook that reads several kinds, and a hook cannot run in a loop, so the nine kinds the page
// reads are nine calls written out, as the sidebar's four slots are (`sidebar/useSidebarCounts.ts`). What that costs is nine collections, and a first page for each until it has answered: the reads of nine lists open
// at once, none of them a read or a watch a list does not already make. A page that is not on screen holds none of them: the host mounts this hook with the page, and the runtime drops a read when its last observer goes.
// The facts are `useConnectionMetadata`, which reads the connection's own facts, never connects it and never acquires one.
//
// The kinds that live in a namespace (Pods, Deployments, StatefulSets, DaemonSets, Jobs, CronJobs and PersistentVolumeClaims) are read in the namespaces the person chose (`ContextV1.scope`, the same in every tab of the connection, as the lists read them),
// and the ones that live in none (Nodes and Namespaces) are the cluster's, whatever is chosen. So the page's totals and what needs attention are those of the namespaces chosen, and its Cluster section is the cluster's: the lane's face says so in its cue.
//
// A connection is never started by a read, so this page starts the one it finds stopped, once, as the lists do: a development shortcut that 1a.7 removes in favour of an explicit Connect (plan D4).

/** The connections are on their way: the page is loading, with nothing to say. */
const WAITING: DetailState = { kind: 'loading' };
/** The plugin has no connection (or is not installed): there is nothing to read, and nothing to retry. The words the lists say. */
const NO_CONNECTIONS: DetailState = { kind: 'failed', message: NO_CONNECTIONS_TEXT };
const READY: DetailState = { kind: 'ready' };

/** Whether the server behind a read does not answer. */
const silent = <TRow extends KindRow>({ failure, state }: KindView<TRow>): boolean => failure?.kind === 'unreachable' || state.kind === 'unreachable';

/** What was last read whole of a connection and its namespaces. */
type Held<T> = { readonly key: string; readonly value: T } | undefined;

/**
 * What one kind says, for the page: what failed in its rows, kept between renders (the rows are the one thing that grows with the cluster, and the page renders again for every read that answers), and the rest of
 * what its read says. A hook, so that it is called as written below, for each kind and in the same order. While its server does not answer, or what was read is being read again, the page says what it last read
 * whole (of this connection and, for a kind that lives in one, these namespaces: `key`): nothing was taken back, and the header says since when it is old. A kind that was never read whole says what its read says, and a
 * refusal takes all back. `rows` are those of what is said, for what else the page counts from them.
 */
function useObservation<TRow extends KindRow>(kind: KindWords, view: KindView<TRow>, rule: Rule<TRow> | undefined, now: number, key: string, unanswered: boolean): Observation & { readonly rows: readonly TRow[] } {
  const { rows } = view;
  const failing = useMemo(() => failingOf(rows, rule, now), [rows, rule, now]);
  const observed = observe(kind, view, rule, now, failing);
  const whole = observed.problem === undefined && observed.complete;
  const [held, hold] = useState<Held<{ readonly rows: readonly TRow[]; readonly failing: Observation['failing'] }>>(undefined);
  const last = held?.key === key ? held.value : undefined;
  if (whole && (last?.rows !== rows || last.failing !== failing)) {
    hold({ key, value: { rows, failing } });
  } else if (observed.problem?.denied === true && held !== undefined) {
    hold(undefined);
  }

  const old = !whole && observed.problem?.denied !== true && (unanswered || view.refreshing);
  return old && last !== undefined ? { ...observed, ...last, loaded: last.rows.length, complete: true, problem: undefined } : { ...observed, rows };
}

/**
 * The CPU and memory rows as they were last answered, until they are answered again: while the server does not answer, and while the Nodes or their usage are read again. An answer is a total, or why there is none,
 * of all the Nodes: never the words of a read that failed. A person who may no longer read one of the two is shown nothing of what was.
 */
function useLastUsage(usage: readonly ClusterRow[], nodes: KindView<NodeRow>, unanswered: boolean, key: string): readonly ClusterRow[] {
  const answer = nodes.complete && usage.length > 0 && usage.every(({ value }) => value.kind === 'ratio' || value.kind === 'words' && value.text !== UNREAD) ? JSON.stringify(usage) : undefined;
  const refused = nodes.state.kind === 'denied' || nodes.failure?.kind === 'denied' || usage.some(({ value }) => value.kind === 'words' && value.text === CURRENT_WORDS.denied);
  const [held, hold] = useState<Held<string>>(undefined);
  if (answer !== undefined && !refused && (held?.key !== key || held.value !== answer)) {
    hold({ key, value: answer });
  } else if (refused && held !== undefined) {
    hold(undefined);
  }

  const waiting = unanswered || nodes.refreshing || (usage.length > 0 && usage.every(({ value }) => value.kind === 'loading'));
  const kept = waiting && !refused && answer === undefined && held?.key === key ? held.value : undefined;
  return useMemo(() => (kept === undefined ? usage : (JSON.parse(kept) as readonly ClusterRow[])), [kept, usage]);
}

export function useOverviewPage({ plugin, route, scope: selection }: ContextV1): DetailPageViewV1 {
  const connection = useChosenConnection(plugin, route.connection);
  const connectionID = connection.chosen?.id;
  const readiness = useConnectionReadiness({ pluginID: plugin, connectionID: connectionID ?? '', enabled: connectionID !== undefined });
  const { phase, message, connect, retry } = readiness;
  const connected = connectionID !== undefined && phase === 'connected';

  useEffect(() => {
    if (connectionID !== undefined && phase === 'disconnected') {
      void connect();
    }
  }, [connectionID, phase, connect]);

  const narrowed = useNamespaceScope(selection);
  const options = { pluginID: plugin, connectionID, scope: narrowed };
  const pods = useKindRows(podDefinition, options);
  const deployments = useKindRows(deploymentDefinition, options);
  const statefulSets = useKindRows(statefulSetDefinition, options);
  const daemonSets = useKindRows(daemonSetDefinition, options);
  const jobs = useKindRows(jobDefinition, options);
  const cronJobs = useKindRows(cronJobDefinition, options);
  const claims = useKindRows(persistentVolumeClaimDefinition, options);
  const nodes = useKindRows(nodeDefinition, options);
  const namespaces = useKindRows(namespaceDefinition, options);
  // The facts of a connection are read for one that is connected: a stopped connection has none to say, and a read of them never starts it.
  const metadata = useConnectionMetadata({ pluginID: plugin, connectionID, enabled: connected });

  // A claim is failing when it has waited long enough, and nothing in the data says when that is: the page looks again at the instant the first one that waits will have.
  const now = useNow((at) => nextStuck(claims.rows, at));
  // What is held of a kind is of its connection, and of the namespaces chosen where it lives in one.
  const cluster = connectionID ?? '';
  const read = `${cluster}\n${scopeKey(narrowed ?? ALL_NAMESPACES)}`;
  const unanswered = [pods, deployments, statefulSets, daemonSets, jobs, cronJobs, claims, nodes, namespaces].some(silent);
  const podsSaid = useObservation(podDefinition, pods, podRule, now, read, unanswered);
  const nodesSaid = useObservation(nodeDefinition, nodes, nodeRule, now, cluster, unanswered);
  const inputs = {
    pods: podsSaid,
    deployments: useObservation(deploymentDefinition, deployments, workloadRule, now, read, unanswered),
    statefulSets: useObservation(statefulSetDefinition, statefulSets, workloadRule, now, read, unanswered),
    daemonSets: useObservation(daemonSetDefinition, daemonSets, daemonSetRule, now, read, unanswered),
    jobs: useObservation(jobDefinition, jobs, jobRule, now, read, unanswered),
    cronJobs: useObservation(cronJobDefinition, cronJobs, undefined, now, read, unanswered),
    claims: useObservation(persistentVolumeClaimDefinition, claims, claimRule, now, read, unanswered),
    nodes: nodesSaid,
    namespaces: useObservation(namespaceDefinition, namespaces, undefined, now, cluster, unanswered),
  };
  const nodeRows = nodesSaid.rows;
  const nodesReady = useMemo(() => nodeRows.filter(nodeIsReady).length, [nodeRows]);
  const usage = useLastUsage(useClusterUsage(plugin, nodes), nodes, unanswered, cluster);
  // The connection whose rows of Needs attention the person asked to see all of.
  const [allOf, setAllOf] = useState<string | undefined>(undefined);
  const podRows = podsSaid.rows;
  const counts = useMemo(() => stateCounts(podRows), [podRows]);
  const podStates = podStatesOf(inputs.pods, counts);
  const warnings = useRecentWarnings(plugin, connectionID, connected, narrowed);

  // The state is the connection's: a connection that is not ready replaces the body, and a read that failed is a row of Needs attention, because one kind that cannot be listed is not a page that cannot be drawn.
  const retryConnection = () => {
    void settled(retry);
  };
  const nothing: DetailState = connection.unchosen === undefined ? NO_CONNECTIONS : { kind: 'failed', message: connection.unchosen };
  const state = connection.chosen === undefined ? (connection.pending ? WAITING : nothing) : (pageState(phase, message, retryConnection) ?? READY);

  // Refresh re-reads every source the page holds. A read that failed is asked again from where it failed (the catalog, the target or the collection); the others refresh their collection.
  const reads = [
    { view: pods, observation: inputs.pods },
    { view: deployments, observation: inputs.deployments },
    { view: statefulSets, observation: inputs.statefulSets },
    { view: daemonSets, observation: inputs.daemonSets },
    { view: jobs, observation: inputs.jobs },
    { view: cronJobs, observation: inputs.cronJobs },
    { view: claims, observation: inputs.claims },
    { view: nodes, observation: inputs.nodes },
    { view: namespaces, observation: inputs.namespaces },
  ];
  const { snapshot, transportAvailable, supported, isLoading, error } = metadata;
  // What the page gives the cards of other plugins (`kubernetes/cluster-overview`): for the connection it reads, with the current facts of its cluster and the count of its Nodes when the page has the whole of it. The compiler keeps the value until a fact changes.
  const nodeCount = nodeCountOf(inputs.nodes);
  const placement = connectionID === undefined ? undefined : clusterPlacement(connectionID, clusterOverviewFacts(connection.chosen?.labels ?? {}, { snapshot, transportAvailable, supported, isLoading, error }, nodeCount));
  const refresh = async (): Promise<void> => {
    // The warnings follow the cluster by themselves: only a read of them that failed is asked again.
    warnings.retry?.();
    // Every read is asked, and the refresh is over when the last has answered. A read whose request the host could not take rejects (`KindView.refresh`), and the page says that the refresh did not finish.
    const answers = await Promise.allSettled([...reads.map(({ view, observation }) => (observation.problem?.retry ?? view.refresh)()), settled(async () => metadata.refresh())]);
    const refused = answers.find((answer) => answer.status === 'rejected');
    if (refused !== undefined) {
      throw refused.reason;
    }
  };
  // The facts are refreshing while a refresh runs on facts that are on screen; the first observation of a connection is not a refresh of anything.
  const refreshing = reads.some(({ view }) => view.refreshing) || (snapshot?.refreshing === true && Object.keys(snapshot.entries).length > 0);

  const source: DetailSource = {
    state,
    view: state.kind === 'ready'
      ? {
          ...overviewView(overviewModel({ ...inputs, nodesReady, usage, podStates, warnings, facts: readFacts(metadata), unanswered }), placement, {
            all: allOf === connectionID,
            toggle: () => {
              setAllOf((held) => (held === connectionID ? undefined : connectionID));
            },
          }),
          // The rows of the warnings stay where they are while the person is on them.
          layer: createElement(WhileOnSection, { section: 'warnings', onChange: warnings.hold }),
        }
      : undefined,
    refreshing,
    refresh,
  };
  // The lane is declared from the first render, whatever is not known yet (`connectionFace`): the connection the page reads. A host that gives the page the choice of namespaces (`ContextV1.scope`) is one that draws the control of the dimension, so the page
  // places it after the connection, with what the choice does not filter here; a host that predates it says nothing, and the lane is the connection's alone, as it was.
  const namespacesFace = selection === undefined ? [] : [namespacesControl(narrowed ?? ALL_NAMESPACES, [nodeDefinition.nouns.other, namespaceDefinition.nouns.other])];
  return { scope: [connectionFace(connection), ...namespacesFace], source };
}
