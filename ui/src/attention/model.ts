import type { LinkTarget } from '@omniviewdev/kit';
import type { ConnectionFindingsV1, ConnectionFindingV1, FindingsV1, GraphResourceTarget } from '@omniviewdev/runtime/ui/v2';

import { uncovered, type Failing, type ListedPod, type MutedTarget, type Uncovered } from './failing';
import { CLUSTER_WIDE, countedNoun, nounOf, typeWords, wholeWords } from './words';

// What needs attention, on the cluster Overview and on a Namespace's page: what the plugin's checks found, as the host answers it (`ctx.findings.connection`), and beside it what the page's own lists say is failing and no finding
// speaks of (`failing.ts`). A pure function of the answer and of what the page itself could not read, so every state is a value to look at. An empty list says `No findings`, and only where the host says that all was checked and
// nothing fails: it is what the checks and the lists say, never that all is well.

/** What a row says of itself: a text, and for a fact that is not current, when it was last read (the view keeps that current). */
export type Words = { readonly text: string; readonly stale?: { readonly at: number | undefined } };

/** The glyph of a row: how bad what was found is, or what kind of thing the row says beside it. */
export type Mark = 'error' | 'attention' | 'unchecked' | 'checking' | 'muted' | 'clear';

export type AttentionRow = {
  readonly id: string;
  readonly mark: Mark;
  readonly title: string;
  readonly detail?: Words | undefined;
  /** A row with none is not a link. */
  readonly to?: LinkTarget | undefined;
};

export type Attention = {
  /** What the checks found, and what fails beside it, errors first. */
  readonly found: readonly AttentionRow[];
  /** What stands beside it and stays in sight: what was not checked, what could not be read, or that nothing needs attention. */
  readonly said: readonly AttentionRow[];
  /** How many rows of what was found there are, when all was checked: what a person counts on the card. Nothing when none is (no zero is made up), and nothing while there may be more than the rows say. */
  readonly count: number | undefined;
  /** Asks again every read of the page that failed and can be asked again. */
  readonly retry: (() => void) | undefined;
};

/** What the host answered: of the namespaces asked, and, where a choice of namespaces leaves them out, of the whole connection, for the objects that are in none (`cluster`). */
export type AttentionRead = {
  /** The host can answer for a connection at all: an older one cannot. */
  readonly supported: boolean;
  readonly findings: ConnectionFindingsV1;
  readonly cluster?: ConnectionFindingsV1 | undefined;
  /** The plugin and connection that were read, for a link to an object that the lists name. */
  readonly at?: { readonly pluginID: string; readonly connection: string } | undefined;
};

/** A kind the page could not read: its own row, which says more than the checks' word for the type. */
export type Unread = { readonly type: string; readonly denied: boolean; readonly row: AttentionRow };

export type AttentionOptions = {
  /** Say the namespace of an object: not on a Namespace's own page. */
  readonly namespaces?: boolean;
  readonly unreadable?: readonly Unread[];
  /** What else the page says beside the findings. */
  readonly also?: readonly AttentionRow[];
  /** What fails by the lists' own rules (`kinds.ts`): each that no finding speaks of is a row. */
  readonly failing?: readonly Failing[];
  /** All the Pods the page has read, by which a finding on one speaks of its owner. */
  readonly pods?: readonly ListedPod[] | undefined;
  /** A list is still being read, so that nothing fails is not known. */
  readonly reading?: boolean;
  /** The object the page is of, and what was found on it: it is in no namespace, so no read of the namespaces holds it. Its findings come first. */
  readonly own?: { readonly name: string; readonly findings: FindingsV1 } | undefined;
  readonly retry?: (() => void) | undefined;
};

const grouped = (value: number): string => value.toLocaleString('en-US');

/** The first two names of `total`, and how many more: `api-1, api-2 and 3 more`. */
export function firstNames(names: readonly string[], total: number = names.length): string {
  const first = names.slice(0, 2);
  return `${first.join(', ')}${total > first.length ? ` and ${grouped(total - first.length)} more` : ''}`;
}

const linkTo = ({ pluginID, route, reference: { address: { provider, type, scope, id } } }: GraphResourceTarget): LinkTarget => ({ resource: { plugin: pluginID, connection: route.connection, reference: { address: { provider, type, scope, id } } } });

function foundRow({ id, severity, title, sentence, name, target, members, stale }: ConnectionFindingV1, namespaces: boolean): AttentionRow {
  const namespace = namespaces ? target?.reference.address.scope.find((part) => part.dimension === 'namespace')?.value : undefined;
  return {
    id: `finding:${id}`,
    mark: severity === 'warning' ? 'attention' : 'error',
    title: title === '' ? sentence : title,
    // A row that stands for several says how many, and of what.
    detail: { text: [name, namespace, members > 1 ? `${grouped(members)} ${countedNoun(target?.reference.address.type)}` : undefined, stale ? 'not confirmed' : undefined].filter(Boolean).join(' \u00b7 ') },
    to: target === undefined ? undefined : linkTo(target),
  };
}

/** A failing object that no finding speaks of, in the words its list says of it. */
function failingRow({ type, noun, name, namespace, word, role, members, address }: Uncovered, namespaces: boolean, at: AttentionRead['at']): AttentionRow {
  return {
    id: `failing:${type}:${namespace}/${name}:${word}`,
    mark: role,
    title: word,
    detail: { text: [name, namespaces ? namespace : undefined, members > 1 ? `${grouped(members)} ${countedNoun(type)}` : noun].filter(Boolean).join(' \u00b7 ') },
    to: at === undefined || address === undefined ? undefined : { resource: { plugin: at.pluginID, connection: at.connection, reference: { address: { provider: address.provider, type: address.type, scope: address.scope, id: address.id } } } },
  };
}

/** The findings of the page's own object. A note (`info`) is no problem. */
function ownRows({ name, findings }: NonNullable<AttentionOptions['own']>): readonly AttentionRow[] {
  const listed = findings.state === 'ready' ? findings.findings : [];
  return listed.flatMap(({ id, severity, sentence, stale }): readonly AttentionRow[] =>
    severity === 'info' ? [] : [{ id: `own:${id}`, mark: severity === 'warning' ? 'attention' : 'error', title: sentence, detail: { text: stale ? `${name} \u00b7 not confirmed` : name } }]);
}

/** Why the page's own object was not judged, in the word of a type that was not checked; nothing where all of it was, or where no check of it is on, which is no gap. */
function ownGap({ findings }: NonNullable<AttentionOptions['own']>): string | undefined {
  if (findings.state !== 'ready') {
    return undefined;
  }

  if (findings.checked) {
    return findings.couldNotJudge > 0 ? 'undecided' : undefined;
  }

  return findings.why === 'no-check' || findings.why === 'turned-off' ? undefined : findings.why;
}

/** The kinds of the Workloads table that no check speaks of: a finding on one of them cannot be among those that are not listed. */
const UNCHECKED_KINDS: Readonly<Record<string, true>> = { 'k8s:apps/statefulsets': true, 'k8s:apps/daemonsets': true };

/** The host draws this many rows of a list section and cuts what is past them (its `SECTION_LIMITS.listRows`). */
const LIST_ROWS = 200;

const membersOf = (findings: readonly ConnectionFindingV1[]): number => findings.reduce((total, finding) => total + finding.members, 0);

const inNoNamespace = ({ target }: { readonly target?: ConnectionFindingV1['target'] }): boolean => target?.reference.address.scope.length === 0;

/** The objects that an answer says have muted findings. An older host says none, and neither does an answer that is not in. */
const mutedTargetsOf = (answer: ConnectionFindingsV1 | undefined): readonly MutedTarget[] => (answer?.state === 'ready' ? (answer as { readonly mutedTargets?: readonly MutedTarget[] }).mutedTargets ?? [] : []);

const countOf = (muted: readonly MutedTarget[]): number => muted.reduce((total, { count }) => total + count, 0);

/** Worst first, and among those as bad what is in no namespace (a Node) before what is in one: much may fail because of it. */
const placeOf = (finding: ConnectionFindingV1): number => (finding.severity === 'warning' ? 2 : 0) + (inNoNamespace(finding) ? 0 : 1);

/** The rows that say what of an answer was not checked: why of the whole connection, and the types, those of one why in one row. A type of which the page has a row of its own is not said twice. */
function gapRows(answer: ConnectionFindingsV1, unreadable: ReadonlySet<string>, only: ((type: string) => boolean) | undefined): readonly AttentionRow[] {
  if (answer.state !== 'ready' || answer.checked) {
    return [];
  }

  const types = new Map<string, string[]>();
  for (const { type, why } of answer.notChecked) {
    if (!unreadable.has(type) && (only === undefined || only(type))) {
      types.set(why, [...(types.get(why) ?? []), nounOf(type)]);
    }
  }

  const rows = [...types].map(([why, nouns]): AttentionRow => {
    const { mark, said, detail } = typeWords(why);
    return { id: `gap:${why}`, mark, title: `${firstNames(nouns)} ${said}`, detail: { text: detail } };
  });
  // Of the second read only the types count: its why of the whole connection is the first one's.
  return answer.why === undefined || only !== undefined ? rows : [{ id: `why:${answer.why}`, ...wholeWords(answer.why) }, ...rows];
}

/** Whether an answer counts all there is: everything was checked, or what was not is what the person may not read, which holds nothing to count. */
const counted = (answer: ConnectionFindingsV1): boolean => answer.state === 'ready' && (answer.checked || (answer.why === undefined && answer.notChecked.every(({ why }) => why === 'denied')));

export function attentionOf({ supported, findings, cluster, at }: AttentionRead, { namespaces = false, unreadable = [], also = [], failing = [], pods, reading = false, own, retry }: AttentionOptions = {}): Attention {
  const reads = cluster === undefined ? [findings] : [findings, cluster];
  const answers: readonly { readonly state: string }[] = own === undefined ? reads : [...reads, own.findings];
  const listed = findings.state === 'ready' ? findings.findings : [];
  const wide = cluster?.state === 'ready' ? cluster.findings.filter(inNoNamespace) : [];
  // The sort is stable, so the host's order holds beside it.
  const all = [...wide, ...listed].sort((a, b) => placeOf(a) - placeOf(b));
  const first = own === undefined ? [] : ownRows(own);
  const said: AttentionRow[] = [];
  if (answers.some((answer) => answer.state === 'unavailable')) {
    said.push({ id: 'unavailable', mark: 'unchecked', title: 'Not checked', detail: { text: supported ? 'The findings could not be read' : 'This Omniview does not show findings' } });
  }

  const gone = new Set(unreadable.map(({ type }) => type));
  said.push(...gapRows(findings, gone, undefined));
  if (cluster !== undefined) {
    // The types of the second read that are in no namespace, which the first one does not speak of.
    said.push(...gapRows(cluster, gone, (type) => CLUSTER_WIDE.has(type)));
    if (cluster.state === 'ready' && cluster.total > membersOf(cluster.findings)) {
      said.push({ id: 'cluster-more', mark: 'unchecked', title: 'Partly listed', detail: { text: 'Cluster-wide findings are not all listed' } });
    }
  }

  // Why the whole connection was not checked is why its object was not: it is said once.
  const gap = own === undefined || (findings.state === 'ready' && !findings.checked && findings.why !== undefined) ? undefined : ownGap(own);
  if (gap !== undefined) {
    const { mark, said: word, detail } = typeWords(gap);
    said.push({ id: 'own-gap', mark, title: `${nounOf('k8s:/namespaces')} ${word}`, detail: { text: detail } });
  }

  const loading = answers.some((answer) => answer.state === 'loading');
  const total = (findings.state === 'ready' ? findings.total : 0) + membersOf(wide);
  // Which failing objects a finding speaks of is known once the findings are in: before that a row would come and go. Past the host's bound some are not listed. It lists the worst first, so with a warning among the listed every error
  // is listed. A warning that is not listed may still be of an object that its list calls an error (a Job), so only the errors of the kinds that no check speaks of are rows of their own then.
  const partial = total > membersOf(all);
  const bare = loading || (partial && !listed.some(({ severity }) => severity === 'warning')) ? []
    : uncovered(failing, all, [...mutedTargetsOf(findings), ...mutedTargetsOf(cluster)], pods).filter((one) => !partial || (one.role === 'error' && one.type in UNCHECKED_KINDS));
  if (loading || reading) {
    said.push({ id: 'loading', mark: 'checking', title: 'Looking for problems' });
  }

  // What is muted is said beside whatever else is: of the second read, that of what is in no namespace.
  const wideTargets = mutedTargetsOf(cluster);
  const muted = (findings.state === 'ready' ? findings.muted : 0) + countOf(wideTargets.filter(inNoNamespace));
  if (muted > 0) {
    said.push({ id: 'muted', mark: 'muted', title: `${grouped(muted)} muted ${muted === 1 ? 'finding' : 'findings'}`, detail: { text: 'Snoozed or suppressed' } });
  } else if (cluster?.state === 'ready' && cluster.muted > countOf(wideTargets)) {
    // Which of them are in no namespace is not told, so no number is said.
    said.push({ id: 'muted', mark: 'muted', title: 'Muted findings in this cluster', detail: { text: 'Snoozed or suppressed' } });
  }

  said.push(...unreadable.map(({ row }) => row), ...also);
  const none = first.length === 0 && all.length === 0;
  if (none && said.length === 0 && failing.length === 0) {
    said.push({ id: 'clear', mark: 'clear', title: 'No findings' });
  }

  // What is not listed is said in a row that is among those the host draws.
  const rows = [...all.map((finding) => ({ row: foundRow(finding, namespaces), members: finding.members, listed: true })), ...bare.map((one) => ({ row: failingRow(one, namespaces, at), members: 1, listed: false }))]
    .sort((a, b) => Number(a.row.mark === 'attention') - Number(b.row.mark === 'attention'));
  const room = LIST_ROWS - first.length - said.length;
  const shown = rows.length > room || total > membersOf(all) ? rows.slice(0, room - 1) : rows;
  const found = [...first, ...shown.map(({ row }) => row)];
  const unlisted = rows.length - shown.length - rows.slice(shown.length).filter((one) => one.listed).length;
  const more = total - shown.reduce((sum, one) => sum + (one.listed ? one.members : 0), 0) + unlisted;
  const judged = own === undefined || (own.findings.state === 'ready' && ownGap(own) === undefined);
  const whole = more <= 0 && !reading && judged && reads.every(counted) && unreadable.every(({ denied }) => denied) && !said.some(({ id }) => id === 'cluster-more');
  const count = whole && found.length > 0 ? found.length : undefined;
  if (more > 0) {
    found.push({ id: 'more', mark: 'attention', title: unlisted > 0 ? `${grouped(more)} more` : `${grouped(more)} more ${more === 1 ? 'finding' : 'findings'}` });
  }

  return { found, said, count, retry };
}
