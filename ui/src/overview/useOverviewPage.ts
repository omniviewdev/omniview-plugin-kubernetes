import type { ContextV1, DetailPageViewV1, DetailSource, DetailState } from '@omniviewdev/runtime/ui/pages/v1';
import { useConnectionMetadata, useConnectionReadiness } from '@omniviewdev/runtime/ui/v2';
import { createElement, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useAttentionRead } from '../attention/useAttention';
import { useMissingClass } from '../attention/useMissingClass';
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
import { daemonSetRule, jobRule, podRule, workloadRule, type Rule } from '../kinds/verdicts';
import { useClusterUsage } from '../metrics/cluster';
import { CURRENT_WORDS, readWhen, UNREAD } from '../metrics/words';
import { ALL_NAMESPACES, namespacesOf, scopeKey } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';

import { readFacts } from './facts';
import { datedVersion, forget, keep, leave, loginOf, notAfter, recall, subscribe } from './held';
import { NOT_READ_YET, overviewModel, type ClusterRow } from './model';
import { observe, type KindWords, type Observation } from './observation';
import { podStatesOf, stateCounts } from './podStates';
import { pageState } from './state';
import { useFailingRows } from './useFailingRows';
import { useForgetWhenStopped } from './useForgetWhenStopped';
import { overviewView } from './view';
import { NO_WARNINGS, useRecentWarnings, type Warnings } from './warnings';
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

/** The names under which the usage and the warnings are held (`held.ts`). */
const USAGE = 'usage';
const WARNINGS = 'warnings\n';

/** How far the page's time may be from the header's and be the same to a person: it then says none of its own. */
const SAME_TIME_MS = 2 * 60_000;

/** Which of the page's reads have ended unanswered, of which connection. */
type Quiet = { readonly connection: string | undefined; readonly reads: readonly boolean[] };
const NOT_QUIET: Quiet = { connection: undefined, reads: [] };

/** What the page says where nothing of a silent cluster was ever read. */
const NOTHING_READ = 'The cluster does not answer, and nothing of it has been read yet.';

/** How many of the Nodes are ready. */
const readyOf = (rows: readonly NodeRow[]): number => rows.filter(nodeIsReady).length;
const nothingElse = (): undefined => undefined;

/**
 * Keeps what the page shows whole and live, and says when it last did: the moment it stops, because the loss is noticed, the page goes, or it turns to other namespaces. Layout effects, so that a loss is dated before
 * the host's last contact is laid over it (`notAfter`).
 */
function useKept(live: boolean, connection: string, login: string, thing: string, value: unknown): void {
  useLayoutEffect(() => {
    if (live) {
      keep(connection, login, thing, value);
    }
  }, [live, connection, login, thing, value]);
  useLayoutEffect(() => (live ? () => leave(connection, login, thing) : undefined), [live, connection, login, thing]);
}

/** What was last read whole of a connection and its namespaces. */
type Held<T> = { readonly key: string; readonly value: T } | undefined;

/**
 * The connection a thing is read of, and its login: what is held of another is nothing. `unanswered`: the cluster does not answer a read. Where no read of the page is answered besides, `deaf`: every one of them has
 * ended unanswered, and the page may say that the cluster does not answer; `waiting`: some have not ended yet, and the page is loading.
 */
type Of = { readonly connection: string; readonly login: string; readonly unanswered: boolean; readonly deaf: boolean; readonly waiting: boolean };

/** What is kept of one kind: its counts and what fails, and what else the page says of its rows. */
type LastRead<X> = { readonly loaded: number; readonly failing: Observation['failing']; readonly extra: X };

/** What is said of one kind, with `extra` of its rows, and `at` where the page has to say when it was read. */
type Said<X> = Observation & { readonly extra: X; readonly at?: number | undefined };

/**
 * Whether `value` was read of the connection and login that `key` names: what was there as they changed was read of the old ones, and only what arrives after is of the new. A key of nothing says of no connection.
 */
function useArrived(key: string, value: unknown): boolean {
  const [seen, see] = useState<{ readonly key: string; readonly old: unknown }>({ key, old: undefined });
  if (seen.key !== key) {
    see({ key, old: seen.key === '' ? undefined : value });
    return false;
  }

  return seen.old === undefined || seen.old !== value;
}

/**
 * What one kind says, for the page: what failed in its rows, kept between renders (the rows are the one thing that grows with the cluster, and the page renders again for every read that answers), and the rest of
 * what its read says, with `summary` of the rows. A hook, so that it is called as written below, for each kind and in the same order. While its server does not answer, or what was read is being read again, the page
 * says what it last read whole (of this connection and, for a kind that lives in one, these namespaces: `scope`), also a page that is opened again (`held.ts`): nothing was taken back. A kind of which nothing is held
 * is said to be not read yet, never as a part of itself, and a refusal takes all back.
 */
function useObservation<TRow extends KindRow, X>(
  kind: KindWords, view: KindView<TRow>, rule: Rule<TRow> | undefined, { connection, login, unanswered, deaf, waiting }: Of, scope: string, summary: (rows: readonly TRow[]) => X,
): Said<X> {
  const { rows } = view;
  const failing = useFailingRows(rows, rule);
  const extra = useMemo(() => summary(rows), [rows, summary]);
  const observed = observe(kind, view, rule, failing);
  const { loaded } = observed;
  const arrived = useArrived(connection === '' ? '' : `${connection}\n${login}`, rows);
  const whole = observed.problem === undefined && observed.complete && arrived;
  const refused = observed.problem?.denied === true;
  const key = `${connection}\n${login}\n${scope}`;
  const thing = `${kind.type}\n${scope}`;
  const value = useMemo(() => ({ loaded, failing, extra }), [loaded, failing, extra]);
  const [held, hold] = useState<Held<LastRead<X>>>(undefined);
  if (whole && (held?.key !== key || held.value !== value)) {
    hold({ key, value });
  } else if (refused && held !== undefined) {
    hold(undefined);
  }

  useEffect(() => {
    if (refused) {
      forget(connection, `${kind.type}\n`);
    }
  }, [refused, connection, kind.type]);
  useKept(whole && !unanswered, connection, login, thing, value);

  if ((observed.problem === undefined && observed.complete) || refused || !(unanswered || view.refreshing)) {
    return { ...observed, extra };
  }

  // What another page kept is for a cluster that does not answer, and nothing else.
  const mine = held?.key === key ? held.value : undefined;
  const stored = unanswered ? recall<LastRead<X>>(connection, login, thing) : undefined;
  const last = mine ?? stored?.value;
  if (last !== undefined) {
    return { ...observed, ...last, complete: true, problem: undefined, at: stored?.at };
  }

  // Of a cluster that does not answer, a part of a set says nothing of the set. One kind that cannot be read of a cluster that answers is a kind that failed, and until it is known which of the two it is, it loads.
  return (deaf || waiting) && (silent(view) || rows.length > 0)
    ? { ...observed, extra: summary([]), failing: [], loaded: 0, complete: false, problem: undefined, unread: deaf }
    : { ...observed, extra };
}

/** The CPU and memory rows, and when they were read where the page has to say it. */
type Usage = { readonly rows: readonly ClusterRow[]; readonly at?: number | undefined };

/**
 * The CPU and memory rows as they were last answered, until they are answered again: while the server does not answer, and while the Nodes or their usage are read again. An answer is a total, or why there is none,
 * of all the Nodes: never the words of a read that failed. A person who may no longer read one of the two is shown nothing of what was.
 */
function useLastUsage(usage: readonly ClusterRow[], nodes: KindView<NodeRow>, { connection, login, unanswered, deaf }: Of): Usage {
  const answer = nodes.complete && usage.length > 0 && usage.every(({ value }) => value.kind === 'ratio' || value.kind === 'words' && value.text !== UNREAD) ? JSON.stringify(usage) : undefined;
  const refused = nodes.state.kind === 'denied' || nodes.failure?.kind === 'denied' || usage.some(({ value }) => value.kind === 'words' && value.text === CURRENT_WORDS.denied);
  const arrived = useArrived(connection === '' ? '' : `${connection}\n${login}`, answer);
  const key = `${connection}\n${login}`;
  const [held, hold] = useState<Held<string>>(undefined);
  if (answer !== undefined && arrived && !refused && (held?.key !== key || held.value !== answer)) {
    hold({ key, value: answer });
  } else if (refused && held !== undefined) {
    hold(undefined);
  }

  useEffect(() => {
    if (refused) {
      forget(connection, USAGE);
    }
  }, [refused, connection]);
  useKept(answer !== undefined && arrived && !refused && !unanswered, connection, login, USAGE, answer);

  const stale = unanswered || nodes.refreshing || (usage.length > 0 && usage.every(({ value }) => value.kind === 'loading'));
  const mine = held?.key === key ? held.value : undefined;
  const stored = unanswered ? recall<string>(connection, login, USAGE) : undefined;
  const last = !stale || refused || answer !== undefined ? undefined : mine ?? stored?.value;
  const at = last === undefined ? undefined : stored?.at;
  const rows = useMemo(() => {
    if (last !== undefined) {
      return JSON.parse(last) as readonly ClusterRow[];
    }

    return deaf && answer === undefined && !refused ? usage.map((row) => ({ ...row, value: { kind: 'words' as const, text: NOT_READ_YET } })) : usage;
  }, [last, deaf, answer, refused, usage]);
  return { rows, at };
}

/** The recent warnings as they were last read, while the cluster does not answer and those that are read now are not whole. */
function useLastWarnings(warnings: Warnings, { connection, login, unanswered, deaf }: Of, scope: string): Warnings & { readonly at?: number | undefined } {
  const whole = warnings.note === undefined || warnings.note === NO_WARNINGS;
  const refused = warnings.note !== undefined && warnings.note.startsWith('You do not have permission');
  const thing = `${WARNINGS}${scope}`;
  const { title, rows, note } = warnings;
  const arrived = useArrived(connection === '' ? '' : `${connection}\n${login}`, rows);
  useEffect(() => {
    if (refused) {
      forget(connection, WARNINGS);
    }
  }, [refused, connection]);
  const value = useMemo(() => ({ title, rows, note }), [title, rows, note]);
  useKept(whole && arrived && !refused && !unanswered, connection, login, thing, value);
  if (!unanswered || refused || whole) {
    return warnings;
  }

  const last = recall<Pick<Warnings, 'title' | 'rows' | 'note'>>(connection, login, thing);
  if (last !== undefined) {
    return { ...last.value, retry: undefined, at: last.at };
  }

  return !deaf ? warnings : { title: warnings.title, rows: [], note: 'Warnings were not read yet.', retry: undefined };
}

export function useOverviewPage({ plugin, route, scope: selection, findings }: ContextV1): DetailPageViewV1 {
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

  // What is held of a kind is of its connection and login, and of the namespaces chosen where it lives in one.
  const chosen = scopeKey(narrowed ?? ALL_NAMESPACES);
  const views = [pods, deployments, statefulSets, daemonSets, jobs, cronJobs, claims, nodes, namespaces];
  // The server answered a read: a whole set, a refusal, a demand to sign in or another error of its own.
  const answered = views.some(({ complete, state, failure }) => complete || [state.kind, failure?.kind].some((kind) => kind === 'denied' || kind === 'needs-sign-in' || kind === 'failed'));
  // Which reads have ended unanswered since the cluster last answered one. A retry reads again, and takes none of that back: the page does not turn to Loading and back at each retry.
  const [quiet, setQuiet] = useState<Quiet>(NOT_QUIET);
  const held = quiet.connection === connectionID ? quiet.reads : NOT_QUIET.reads;
  const ended = views.map((view, index) => connected && !answered && (held[index] === true || silent(view)));
  if (quiet.connection !== connectionID || ended.some((is, index) => is !== (held[index] === true))) {
    setQuiet({ connection: connectionID, reads: ended });
  }

  const unanswered = views.some(silent) || ended.includes(true);
  const deaf = ended.includes(true) && views.every(({ state }, index) => ended[index] === true || state.kind === 'unsupported');
  // Once a cluster that answered no read answers one, what still says it did not is asked again at once, and once: the host's own next try can be half a minute away.
  const standing = views.some(({ complete }) => complete);
  const recovery = useRef<{ readonly connection: string | undefined; readonly asked: Set<number> }>(undefined);
  useEffect(() => {
    // Two or more: one kind that fails alone, before the others have answered a first time, is no silent cluster.
    if (!standing && ended.filter(Boolean).length > 1) {
      recovery.current = { connection: connectionID, asked: new Set() };
      return;
    }

    const since = recovery.current;
    if (since === undefined || since.connection !== connectionID || !standing) {
      return;
    }

    views.forEach((view, index) => {
      if (!since.asked.has(index) && silent(view)) {
        since.asked.add(index);
        void settled(view.retry);
      }
    });
    // Every read has got over it: one that fails from here on fails alone.
    if (views.every((view) => !silent(view) && view.state.kind !== 'loading')) {
      recovery.current = undefined;
    }
  });
  // The connection whose reads the sentence's Retry is asking for.
  const [retrying, setRetrying] = useState<string>();
  const of = { connection: connectionID ?? '', login: loginOf(connection.chosen), unanswered, deaf, waiting: unanswered && !answered && !deaf };
  useForgetWhenStopped(connectionID, phase);
  const podsSaid = useObservation(podDefinition, pods, podRule, of, chosen, stateCounts);
  const nodesSaid = useObservation(nodeDefinition, nodes, undefined, of, '', readyOf);
  const missing = useMissingClass(plugin, connected ? connectionID : undefined, claims.rows);
  const inputs = {
    pods: podsSaid,
    deployments: useObservation(deploymentDefinition, deployments, workloadRule, of, chosen, nothingElse),
    statefulSets: useObservation(statefulSetDefinition, statefulSets, workloadRule, of, chosen, nothingElse),
    daemonSets: useObservation(daemonSetDefinition, daemonSets, daemonSetRule, of, chosen, nothingElse),
    jobs: useObservation(jobDefinition, jobs, jobRule, of, chosen, nothingElse),
    cronJobs: useObservation(cronJobDefinition, cronJobs, undefined, of, chosen, nothingElse),
    claims: useObservation(persistentVolumeClaimDefinition, claims, missing.rule, of, chosen, nothingElse),
    nodes: nodesSaid,
    namespaces: useObservation(namespaceDefinition, namespaces, undefined, of, '', nothingElse),
  };
  const nodesReady = nodesSaid.extra;
  // What needs attention is what the checks found in the namespaces chosen, and on the objects that are in none, which a choice does not narrow.
  const attention = useAttentionRead(findings, plugin, connected ? connectionID : undefined, namespacesOf(narrowed ?? ALL_NAMESPACES), true);
  const usage = useLastUsage(useClusterUsage(plugin, nodes), nodes, of);
  // A read that holds rows of a silent server says when it last answered.
  const heard = views.filter(silent).map((view) => Date.parse(view.asOf ?? '')).filter((at) => !Number.isNaN(at));
  const contact = heard.length > 0 ? Math.max(...heard) : undefined;
  useLayoutEffect(() => {
    if (contact !== undefined) {
      notAfter(of.connection, contact);
    }
  }, [of.connection, contact]);
  // The times of what is kept are set as a page stops showing it, which can be this one just now.
  useSyncExternalStore(subscribe, datedVersion);
  // The connection whose rows of Needs attention the person asked to see all of.
  const [allOf, setAllOf] = useState<string | undefined>(undefined);
  const podStates = podStatesOf(inputs.pods, podsSaid.extra);
  const recent = useRecentWarnings(plugin, connectionID, connected, narrowed);
  const warnings = { ...useLastWarnings(recent, of, chosen), hold: recent.hold };
  // The header says since when for the reads that hold rows of a silent server. The page says its own time only where what it kept is not of that one, and says what it dates.
  const header = Math.min(...views.filter((view) => silent(view) && view.rows.length > 0).map((view) => Date.parse(view.asOf ?? '')).filter((at) => !Number.isNaN(at)));
  const dates = [...Object.values(inputs).map(({ at }) => at), usage.at, warnings.at].filter((at) => at !== undefined);
  const oldest = Math.min(...dates);
  const asOf = unanswered && dates.length > 0 && !(Math.abs(header - oldest) <= SAME_TIME_MS) ? `Figures as of ${readWhen(oldest).replace(/^at /, '')}` : undefined;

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
  // The state is the connection's: a connection that is not ready replaces the body, and a read that failed is a row of Needs attention, because one kind that cannot be listed is not a page that cannot be drawn.
  const retryConnection = () => {
    void settled(retry);
  };
  const nothing: DetailState = connection.unchosen === undefined ? NO_CONNECTIONS : { kind: 'failed', message: connection.unchosen };
  // Where nothing was read of a cluster that answers no read, the page says one thing, and not one in every card: that it does not answer, once every read has ended so, and until then that it is loading.
  const nothingRead = (deaf || of.waiting) && Object.values(inputs).every(({ complete }) => !complete) && usage.at === undefined && warnings.at === undefined;
  const readAgain = () => {
    const asked = of.connection;
    setRetrying(asked);
    void Promise.allSettled(reads.map(({ view }) => settled(view.retry))).then(() => {
      setRetrying((held) => (held === asked ? undefined : held));
    });
  };
  const unreadBody: DetailState = deaf ? { kind: 'failed', message: NOTHING_READ, retry: readAgain } : WAITING;
  const body = nothingRead ? unreadBody : READY;
  // The Retry of the sentence says that it is working while what it asked for is under way.
  const reading = deaf && nothingRead && (retrying === of.connection || views.some((view) => view.state.kind === 'loading'));
  const state = connection.chosen === undefined ? (connection.pending ? WAITING : nothing) : (pageState(phase, message, retryConnection) ?? body);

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
  const refreshing = reading || reads.some(({ view }) => view.refreshing) || (snapshot?.refreshing === true && Object.keys(snapshot.entries).length > 0);

  const source: DetailSource = {
    state,
    view: state.kind === 'ready'
      ? {
          ...overviewView(overviewModel({ ...inputs, reading: missing.reading, nodesReady, findings: attention, usage: usage.rows, podStates, warnings, facts: readFacts(metadata), unanswered, asOf }), placement, {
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
