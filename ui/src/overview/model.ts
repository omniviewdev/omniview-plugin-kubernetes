import type { LinkTarget, PageHeaderFact, PageHeaderState, StatusRole } from '@omniviewdev/kit';

import { attentionOf, firstNames, type Attention, type AttentionRead, type AttentionRow, type Unread, type Words } from '../attention/model';
import { versionText } from '../kinds/fields';

import { distributionWords, groupsOf, platformWords, type Fact, type Facts } from './facts';
import type { Observation } from './observation';
import type { Warnings } from './warnings';

// The overview as plain data (the mock's `k8s-cluster.js`): what each section says, from what each kind's read says (`observation.ts`), what the plugin's checks found (`../attention/`) and what the connection's facts say (`facts.ts`). A pure function of its inputs: it
// reads nothing and draws nothing, so every state the page can be in is a value to look at. `view.tsx` draws it; `useOverviewPage.ts` reads it.
//
// The mock's page asks five questions (:1-13). Four are answered here: what needs attention, what runs in it (the Workloads table and the Pods by state), what the cluster is (the Cluster section, with the CPU and memory in use
// now) and what changed (the recent warnings, `warnings.ts`). How loaded it was over time needs history, which no data source answers for a cluster: the page says nothing of it, and no zero or dash stands for it.

const grouped = (value: number): string => value.toLocaleString('en-US');

/** A number or a state in a cell: text, a link (a count of what fails), or a dash that says what is missing. */
export type Figure =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string; readonly to: LinkTarget }
  | { readonly kind: 'missing'; readonly name: string };

export type WorkloadRow = {
  readonly id: string;
  readonly label: string;
  readonly to: LinkTarget;
  /**
   * Nothing for a kind of which there is no object: none of it is not healthy. Objects that fail are said with no mark of how badly: that is the checks' to say (Needs attention), and a mark made here from the lists' state words could say
   * another thing of the same object.
   */
  readonly status: { readonly role?: StatusRole; readonly label: string } | undefined;
  readonly total: Figure;
  readonly failing: Figure;
};

export type Workloads = {
  readonly rows: readonly WorkloadRow[];
  readonly retry: (() => void) | undefined;
};

/** What a row of the Cluster section says. A fact that is not known says why in a person's words (`words`), and one that is not current says so (`stale`). */
export type Value =
  | { readonly kind: 'text'; readonly text: string; readonly tip?: string }
  /** A count that is a link to its list. `note` says what more is known of it: that it could not be refreshed, so that the count is what the last good read held. */
  | { readonly kind: 'link'; readonly text: string; readonly to: LinkTarget; readonly note?: string }
  | { readonly kind: 'stale'; readonly text: string; readonly tip?: string; readonly at: number | undefined }
  | { readonly kind: 'loading' }
  | { readonly kind: 'words'; readonly text: string }
  /** A share of a whole on a bar (`3.2 of 16 cores`): `value` is 0 to 1, `label` names what is measured. */
  | { readonly kind: 'ratio'; readonly value: number; readonly label: string; readonly text: string; readonly tone?: 'warning' | 'error' };

export type ClusterRow = {
  readonly id: string;
  readonly label: string;
  readonly value: Value;
  readonly mono?: true;
  readonly wide?: true;
};

export type OverviewModel = {
  /** The header's chip: the connection's state. */
  /** Absent for a cluster that does not answer. */
  readonly state?: PageHeaderState;
  /** The header's facts: which cluster this is. */
  readonly facts: readonly PageHeaderFact[];
  readonly attention: Attention;
  readonly workloads: Workloads | undefined;
  readonly cluster: readonly ClusterRow[];
  readonly podStates?: readonly ClusterRow[] | undefined;
  readonly warnings?: Warnings | undefined;
};

/** What the overview is made from: what each kind's read says, in the order the mock's table has them, the Nodes that are ready, and the connection's facts. */
export type Inputs = {
  readonly pods: Observation;
  readonly deployments: Observation;
  readonly statefulSets: Observation;
  readonly daemonSets: Observation;
  readonly jobs: Observation;
  readonly cronJobs: Observation;
  readonly claims: Observation;
  readonly nodes: Observation;
  readonly namespaces: Observation;
  /** How many of the Nodes that are here are ready. */
  readonly nodesReady: number;
  /** What the checks found, which is what needs attention. */
  readonly findings: AttentionRead;
  /** The CPU and memory of the Nodes (`../metrics/cluster.ts`), which stand after the Nodes' row. */
  readonly usage?: readonly ClusterRow[];
  /** How many Pods are in each state (`podStates.ts`). */
  readonly podStates?: readonly ClusterRow[];
  /** The recent warnings (`warnings.ts`). */
  readonly warnings?: Warnings;
  readonly facts: Facts;
  /** A read's server does not answer. */
  readonly unanswered?: boolean;
  /** When what is shown was read, where the header does not say it. */
  readonly asOf?: string | undefined;
};

const NOT_REPORTED = 'Not reported by the server';
const COULD_NOT_BE_READ = 'Could not be read';

// --- what needs attention ---------------------------------------------------------------------------------------------------------------------------------------------

/** A kind's list narrowed to the rows with one of `values` in the list's filter `field`: the host shows the filter, and the person clears it (the route parameter `filter` of a filtered list). */
export const narrowed = (page: string, field: string, values: readonly string[]): LinkTarget => ({ page, params: { filter: JSON.stringify({ [field]: values }) } });

/**
 * Whether what is read of a kind is all there is of it: its set is whole, and the last read of it did not fail. Of a set that is not (the first rows, a snapshot of partial or unknown coverage, the rows of a last good read that could not be
 * refreshed) the objects that were seen to fail are at least that many: the objects that were not seen, or that changed since, may fail too.
 */
const isWhole = ({ complete, problem }: Observation): boolean => complete && problem === undefined;

/** The API groups that did not answer, as one row: what the backend says of the catalog, and when it was last read if that is not now. */
function groupsFactRow(fact: Fact): AttentionRow | undefined {
  if (fact.state !== 'current' && fact.state !== 'stale') {
    return undefined;
  }

  const groups = groupsOf(fact.value);
  if (groups === undefined) {
    return undefined;
  }

  const names = groups.names.length === 0 ? '' : firstNames(groups.names, groups.count);
  const detail: Words | undefined = fact.state === 'stale' ? { text: names, stale: { at: fact.observedAt } } : names === '' ? undefined : { text: names };
  return { id: 'api-groups', mark: 'attention', title: `${grouped(groups.count)} API ${groups.count === 1 ? 'group is' : 'groups are'} unavailable`, detail };
}

/** What needs attention: what the checks found, what the page itself could not read, which the findings cannot say in its words, and what the table beside counts as failing where no finding speaks. */
function needsAttention(read: AttentionRead, ranked: readonly Observation[], groups: Fact): Attention {
  const served = ranked.filter((observation) => observation.served);
  const unreadable = served.flatMap(({ kind, problem }): readonly Unread[] =>
    problem === undefined
      ? []
      : [{ type: kind.type, denied: problem.denied, row: { id: `${kind.page}:unreadable`, mark: 'attention', title: `${kind.nouns.other} can't be listed`, detail: { text: problem.cause } } }]);
  const also: AttentionRow[] = [];
  const unread = served.filter((observation) => observation.unread === true).map((observation) => observation.kind.nouns.other);
  if (unread.length > 0) {
    also.push({ id: 'unread', mark: 'attention', title: NOT_READ_YET, detail: { text: `The cluster does not answer, and ${unread.join(', ')} were not read before.` } });
  }

  const unavailable = groupsFactRow(groups);
  if (unavailable !== undefined) {
    also.push(unavailable);
  }

  const failing = served.flatMap(({ kind, failing }) => (failing.length === 0 ? [] : [{ noun: kind.nouns.other, to: narrowed(kind.page, 'problem', [...new Set(failing.map((item) => item.word))]) }]));
  return attentionOf(read, { namespaces: true, unreadable, also, failing, retry: retryOf(served) });
}

/** Asks again every read of `observations` that failed and can be asked again; nothing when none can. */
function retryOf(observations: readonly Observation[]): (() => void) | undefined {
  const retries = observations.flatMap((observation) => (observation.served && observation.problem?.retry !== undefined ? [observation.problem.retry] : []));
  if (retries.length === 0) {
    return undefined;
  }

  return () => {
    for (const retry of retries) {
      void retry();
    }
  };
}

// --- what runs in it ----------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * How many objects a kind holds, as a text: the number when the whole set is here, and `N+` while it is not (the first rows say no count): at least the objects that are here. Nothing when none is.
 */
function totalOf(observation: Observation): string | undefined {
  if (observation.complete) {
    return grouped(observation.loaded);
  }

  return observation.loaded > 0 ? `${grouped(observation.loaded)}+` : undefined;
}

const LOADING: Figure = { kind: 'missing', name: 'Not loaded yet' };
const NOT_AVAILABLE: Figure = { kind: 'text', text: 'Not available' };

/** What a figure says when there is nothing to count: a read that failed says so, and one that is on its way is a dash. */
const unknownFigure = ({ problem, unread }: Observation): Figure => {
  // The row's status says it: a figure's cell is too narrow to say it twice more.
  if (unread === true) {
    return { kind: 'missing', name: NOT_READ_YET };
  }

  return problem === undefined ? LOADING : NOT_AVAILABLE;
};

function totalFigure(observation: Observation): Figure {
  const text = totalOf(observation);
  return text === undefined ? unknownFigure(observation) : { kind: 'text', text };
}

function failingFigure(observation: Observation): Figure {
  const { failing, complete, loaded } = observation;
  // A claim that nothing fails needs a read that succeeded and is whole. A read that failed after the set was held leaves the rows of the last good read (the runtime's query keeps the data of a refetch that failed): they
  // say what was last seen and not what is, so what failed in them is a count of at least that many, and that nothing fails is not known.
  const whole = isWhole(observation);
  if (failing.length > 0) {
    // A count of an incomplete set, or of one that could not be refreshed, is at least that many: the objects that are not here, or that changed since, may fail too.
    return { kind: 'link', text: whole ? grouped(failing.length) : `${grouped(failing.length)}+`, to: narrowed(observation.kind.page, 'problem', [...new Set(failing.map((item) => item.word))]) };
  }

  if (whole) {
    return { kind: 'text', text: 'None failing' };
  }

  // Something was held, whole or not, and is not known to be so now. A kind that has read nothing says why in `unknownFigure`.
  return loaded > 0 || complete ? { kind: 'text', text: 'Not checked' } : unknownFigure(observation);
}

/** What is known first: what fails, then what could not be read, then what is on its way, then that nothing is wrong with what there is. */
function statusOf({ failing, problem, complete, unread, loaded }: Observation): WorkloadRow['status'] {
  if (unread === true) {
    return { role: 'attention', label: NOT_READ_YET };
  }

  if (failing.length > 0) {
    return { label: 'Needs attention' };
  }

  if (problem !== undefined) {
    return { role: 'error', label: problem.denied ? 'Access denied' : 'Read failed' };
  }

  if (!complete) {
    return { role: 'progress', label: 'Loading' };
  }

  return loaded === 0 ? undefined : { role: 'healthy', label: 'Healthy' };
}

function workloadsOf(table: readonly Observation[]): Workloads | undefined {
  const served = table.filter((observation) => observation.served);
  if (served.length === 0) {
    return undefined;
  }

  const rows = served.map((observation): WorkloadRow => ({
    id: observation.kind.page,
    label: observation.kind.nouns.other,
    to: { page: observation.kind.page },
    status: statusOf(observation),
    total: totalFigure(observation),
    failing: failingFigure(observation),
  }));
  return { rows, retry: retryOf(served) };
}

// --- what the cluster is -----------------------------------------------------------------------------------------------------------------------------------------------

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * A fact as a row says it. A fact that is current is its value; one that is not is the last value and when it was read, never drawn as current; one that is not known says why in a person's words: the server did
 * not report it, or it could not be read. Never a dash for a failure.
 */
function valueOf(fact: Fact, say: (text: string) => { readonly text: string; readonly tip?: string }): Value {
  switch (fact.state) {
    case 'loading':
      return { kind: 'loading' };
    case 'absent':
      return { kind: 'words', text: NOT_REPORTED };
    case 'unreadable':
      return { kind: 'words', text: fact.code === 'NOT_REPORTED' ? NOT_REPORTED : COULD_NOT_BE_READ };
    case 'current': {
      const text = textOf(fact.value);
      return text === undefined ? { kind: 'words', text: COULD_NOT_BE_READ } : { kind: 'text', ...say(text) };
    }

    case 'stale': {
      const text = textOf(fact.value);
      return text === undefined ? { kind: 'words', text: COULD_NOT_BE_READ } : { kind: 'stale', ...say(text), at: fact.observedAt };
    }
  }
}

const asGiven = (text: string): { readonly text: string } => ({ text });

/** What a count row says when there is nothing to count. */
const unknownValue = ({ problem, unread }: Observation): Value => {
  if (unread === true) {
    return { kind: 'words', text: NOT_READ_YET };
  }

  return problem === undefined ? { kind: 'loading' } : { kind: 'words', text: problem.denied ? 'Access denied' : COULD_NOT_BE_READ };
};

/** What is said of what was not read before its server stopped answering. */
export const NOT_READ_YET = 'Not read yet';

const COULD_NOT_BE_REFRESHED = 'could not be refreshed';

/**
 * The value of a count row: the count as a link to its list. When the read failed after the count was held, the count is the last good read's and the row says it could not be refreshed (`3 · 3 ready · could not be
 * refreshed`): it is never drawn as current.
 */
function countValue(observation: Observation, text: string): Value {
  const link = { kind: 'link', text, to: { page: observation.kind.page } } as const;
  return observation.problem === undefined ? link : { ...link, note: COULD_NOT_BE_REFRESHED };
}

function nodesRow(observation: Observation, ready: number): ClusterRow | undefined {
  if (!observation.served) {
    return undefined;
  }

  const total = totalOf(observation);
  if (total === undefined) {
    return { id: 'nodes', label: 'Nodes', value: unknownValue(observation) };
  }

  // Of an incomplete set the ready Nodes are those of the Nodes that are here: never the ready ones of the total.
  const text = observation.complete ? `${total} · ${grouped(ready)} ready` : `${total} · ${grouped(ready)} of the first ${grouped(observation.loaded)} ready`;
  return { id: 'nodes', label: 'Nodes', value: countValue(observation, text) };
}

function namespacesRow(observation: Observation): ClusterRow | undefined {
  if (!observation.served) {
    return undefined;
  }

  const total = totalOf(observation);
  return { id: 'namespaces', label: 'Namespaces', value: total === undefined ? unknownValue(observation) : countValue(observation, total) };
}

/**
 * The Cluster section (the mock's :255-282): the Kubernetes version, the Nodes, the CPU and memory they use, the Namespaces and the API server. The mock's Runtime is not here: it is a sum over the Nodes' container
 * runtime, which no Node row carries (`kinds/nodes/row.ts`), and a row without its number would say a zero or a dash for what is not known.
 */
function clusterOf({ nodes, nodesReady, usage = [], namespaces, facts }: Inputs): readonly ClusterRow[] {
  const rows: ReadonlyArray<ClusterRow | undefined> = [
    { id: 'version', label: 'Kubernetes version', value: valueOf(facts.version, versionText) },
    nodesRow(nodes, nodesReady),
    ...(nodes.served ? usage : []),
    namespacesRow(namespaces),
    { id: 'api-server', label: 'API server', value: valueOf(facts.url, asGiven), mono: true, wide: true },
  ];
  return rows.filter((row): row is ClusterRow => row !== undefined);
}

// --- the header ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** A fact that is current and a word, in the words a person reads; while the server does not answer, the last that was. */
function wordOf(fact: Fact, words: (text: string) => string, unanswered: boolean): string | undefined {
  const text = fact.state === 'current' || unanswered && fact.state === 'stale' ? textOf(fact.value) : undefined;
  return text === undefined ? undefined : words(text);
}

/**
 * Which cluster this is (the mock's `identityOf`, k8s-cluster.js:244): the platform or distribution, and the version of the server. Only facts that are current: the header is the cluster's identity, and a fact that
 * is not current would be drawn as if it were (the Cluster section says when one is stale).
 */
function factsOf(facts: Facts, unanswered: boolean): readonly PageHeaderFact[] {
  const platform = wordOf(facts.platform, platformWords, unanswered);
  const distribution = wordOf(facts.distribution, distributionWords, unanswered);
  const version = wordOf(facts.version, (text) => versionText(text).text, unanswered);
  return [platform, distribution === platform ? undefined : distribution, version].filter((text): text is string => text !== undefined).map((text) => ({ text }));
}

/**
 * The overview, from what each kind's read says and what the connection's facts say. The page is only drawn for a connection that is connected, so the chip says so, but for one whose server does not answer, where
 * the header says since when what is shown is old; the connection's other states are the page's own state (`state.ts`), which replaces the body.
 */
export function overviewModel(inputs: Inputs): OverviewModel {
  const { pods, deployments, statefulSets, daemonSets, jobs, cronJobs, claims, nodes, facts, podStates, warnings } = inputs;
  // The mock's order of kinds (`RANK`): the six of the Workloads table, then the claims and the Nodes.
  const table = [pods, deployments, statefulSets, daemonSets, jobs, cronJobs];
  const ranked = [...table, claims, nodes];
  const attention = needsAttention(inputs.findings, ranked, facts.groups);
  return {
    ...(inputs.unanswered === true ? {} : { state: { role: 'healthy' as const, label: 'Connected' } }),
    facts: [...factsOf(facts, inputs.unanswered === true), ...(inputs.asOf === undefined ? [] : [{ text: inputs.asOf }])],
    attention,
    workloads: workloadsOf(table),
    cluster: clusterOf(inputs),
    podStates,
    warnings,
  };
}
