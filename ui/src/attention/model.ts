import type { LinkTarget } from '@omniviewdev/kit';
import type { ConnectionFindingsV1, ConnectionFindingV1, FindingsV1, GraphResourceTarget } from '@omniviewdev/runtime/ui/v2';

import { CLUSTER_WIDE, countedNoun, nounOf, typeWords, wholeWords } from './words';

// What needs attention, on the cluster Overview and on a Namespace's page: what the plugin's checks found, as the host answers it (`ctx.findings.connection`). No page judges an object of its own here. A pure function of the answer
// and of what the page itself could not read, so every state is a value to look at. An empty list says `No findings`, and only where the host says that all was checked and the page
// itself counts nothing failing: it is what the checks say, never that all is well.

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
  /** What the checks found, errors first. */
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
};

/** A kind of which the page itself counts failing objects (the Overview's Workloads table), with the list of them. */
export type Failing = { readonly noun: string; readonly to: LinkTarget };

/** A kind the page could not read: its own row, which says more than the checks' word for the type. */
export type Unread = { readonly type: string; readonly denied: boolean; readonly row: AttentionRow };

export type AttentionOptions = {
  /** Say the namespace of an object: not on a Namespace's own page. */
  readonly namespaces?: boolean;
  readonly unreadable?: readonly Unread[];
  /** What else the page says beside the findings. */
  readonly also?: readonly AttentionRow[];
  /** What the page counts as failing beside this card: named where the card would say that there is nothing. */
  readonly failing?: readonly Failing[];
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

/** The host draws this many rows of a list section and cuts what is past them (its `SECTION_LIMITS.listRows`). */
const LIST_ROWS = 200;

const membersOf = (findings: readonly ConnectionFindingV1[]): number => findings.reduce((total, finding) => total + finding.members, 0);

const inNoNamespace = ({ target }: ConnectionFindingV1): boolean => target?.reference.address.scope.length === 0;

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

export function attentionOf({ supported, findings, cluster }: AttentionRead, { namespaces = false, unreadable = [], also = [], failing = [], own, retry }: AttentionOptions = {}): Attention {
  const reads = cluster === undefined ? [findings] : [findings, cluster];
  const answers: readonly { readonly state: string }[] = own === undefined ? reads : [...reads, own.findings];
  const listed = findings.state === 'ready' ? findings.findings : [];
  const wide = cluster?.state === 'ready' ? cluster.findings.filter(inNoNamespace) : [];
  // Errors first; the sort is stable, so the host's order holds beside it.
  const all = wide.length === 0 ? listed : [...listed, ...wide].sort((a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning'));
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

  if (answers.some((answer) => answer.state === 'loading')) {
    said.push({ id: 'loading', mark: 'checking', title: 'Looking for problems' });
  }

  const none = first.length === 0 && all.length === 0;
  if (none && findings.state === 'ready' && findings.muted > 0) {
    said.push({ id: 'muted', mark: 'muted', title: `${grouped(findings.muted)} muted ${findings.muted === 1 ? 'finding' : 'findings'}`, detail: { text: 'Snoozed or suppressed' } });
  } else if (none && cluster?.state === 'ready' && cluster.muted > 0) {
    // Which of them are in no namespace is not told, so no number is said.
    said.push({ id: 'muted', mark: 'muted', title: 'Muted findings in this cluster', detail: { text: 'Snoozed or suppressed' } });
  }

  said.push(...unreadable.map(({ row }) => row), ...also);
  // Where there is nothing to say, the card says so, unless the page itself counts something failing: then it says that.
  if (none && said.length === 0) {
    said.push(failing.length === 0
      ? { id: 'clear', mark: 'clear', title: 'No findings' }
      : { id: 'failing', mark: 'attention', title: `Failing: ${firstNames(failing.map(({ noun }) => noun))}`, detail: { text: 'No findings' }, to: failing.length === 1 ? failing[0].to : undefined });
  }

  // What is not listed is said in a row that is among those the host draws.
  const room = LIST_ROWS - first.length - said.length;
  const total = (findings.state === 'ready' ? findings.total : 0) + membersOf(wide);
  const shown = all.length > room || total > membersOf(all) ? all.slice(0, room - 1) : all;
  const found = [...first, ...shown.map((finding) => foundRow(finding, namespaces))];
  const more = total - membersOf(shown);
  const judged = own === undefined || (own.findings.state === 'ready' && ownGap(own) === undefined);
  const whole = more <= 0 && judged && reads.every(counted) && unreadable.every(({ denied }) => denied) && !said.some(({ id }) => id === 'cluster-more');
  const count = whole && found.length > 0 ? found.length : undefined;
  if (more > 0) {
    found.push({ id: 'more', mark: 'attention', title: `${grouped(more)} more ${more === 1 ? 'finding' : 'findings'}` });
  }

  return { found, said, count, retry };
}
