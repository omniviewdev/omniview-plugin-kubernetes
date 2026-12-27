import type { LinkTarget } from '@omniviewdev/kit';
import type { ConnectionFindingsV1, ConnectionFindingV1, GraphResourceTarget } from '@omniviewdev/runtime/ui/v2';

import { CLUSTER_WIDE, nounOf, typeWords, wholeWords } from './words';

// What needs attention, on the cluster Overview and on a Namespace's page: what the plugin's checks found, as the host answers it (`ctx.findings.connection`). No page judges an object of its own here. A pure function of the answer
// and of what the page itself could not read, so every state is a value to look at. An empty list says that nothing needs attention only where the host says that all was checked.

/** What a row says of itself: a text, and for a fact that is not current, when it was last read (the view keeps that current). */
export type Words = { readonly text: string; readonly stale?: { readonly at: number | undefined } };

/** The glyph of a row: how bad what was found is, or what kind of thing the row says beside it. */
export type Mark = 'error' | 'attention' | 'unchecked' | 'checking' | 'muted' | 'healthy';

export type AttentionRow = {
  readonly id: string;
  readonly mark: Mark;
  readonly title: string;
  readonly detail?: Words | undefined;
  /** A row with none is not a link. */
  readonly to?: LinkTarget | undefined;
  /** How many objects the row stands for, when more than one. */
  readonly members?: number | undefined;
  readonly tip?: string | undefined;
};

export type Attention = {
  /** What the checks found, errors first. */
  readonly found: readonly AttentionRow[];
  /** What stands beside it and stays in sight: what was not checked, what could not be read, or that nothing needs attention. */
  readonly said: readonly AttentionRow[];
  /** How many findings there are, when all was checked. Nothing when none is (no zero is made up) and nothing while the figure is only a floor. */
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

/** A kind the page could not read: its own row, which says more than the checks' word for the type. */
export type Unread = { readonly type: string; readonly denied: boolean; readonly row: AttentionRow };

export type AttentionOptions = {
  /** Say the namespace of an object: not on a Namespace's own page. */
  readonly namespaces?: boolean;
  readonly unreadable?: readonly Unread[];
  /** What else the page says beside the findings. */
  readonly also?: readonly AttentionRow[];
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
    detail: { text: [name, namespace, stale ? 'not confirmed' : undefined].filter(Boolean).join(' \u00b7 ') },
    to: target === undefined ? undefined : linkTo(target),
    members: members > 1 ? members : undefined,
    tip: sentence,
  };
}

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

export function attentionOf({ supported, findings, cluster }: AttentionRead, { namespaces = false, unreadable = [], also = [], retry }: AttentionOptions = {}): Attention {
  const reads = cluster === undefined ? [findings] : [findings, cluster];
  const listed = findings.state === 'ready' ? findings.findings : [];
  const wide = cluster?.state === 'ready' ? cluster.findings.filter(inNoNamespace) : [];
  const rows = [...listed, ...wide].map((finding) => foundRow(finding, namespaces));
  // Errors first; the sort is stable, so the host's order holds beside it.
  const found = wide.length === 0 ? rows : rows.sort((a, b) => Number(b.mark === 'error') - Number(a.mark === 'error'));
  const total = (findings.state === 'ready' ? findings.total : 0) + membersOf(wide);
  const more = findings.state === 'ready' ? findings.total - membersOf(listed) : 0;
  const said: AttentionRow[] = [];
  if (reads.some((answer) => answer.state === 'unavailable')) {
    said.push({ id: 'unavailable', mark: 'unchecked', title: 'Not checked', detail: { text: supported ? 'The findings could not be read' : 'This Omniview does not show findings' } });
  }

  const own = new Set(unreadable.map(({ type }) => type));
  said.push(...gapRows(findings, own, undefined));
  if (cluster !== undefined) {
    // The types of the second read that are in no namespace, which the first one does not speak of.
    said.push(...gapRows(cluster, own, (type) => CLUSTER_WIDE.has(type)));
    if (cluster.state === 'ready' && cluster.total > membersOf(cluster.findings)) {
      said.push({ id: 'cluster-more', mark: 'unchecked', title: 'Partly listed', detail: { text: 'Cluster-wide findings are not all listed' } });
    }
  }

  if (reads.some((answer) => answer.state === 'loading')) {
    said.push({ id: 'loading', mark: 'checking', title: 'Looking for problems' });
  }

  if (found.length === 0 && findings.state === 'ready' && findings.muted > 0) {
    said.push({ id: 'muted', mark: 'muted', title: `${grouped(findings.muted)} muted ${findings.muted === 1 ? 'finding' : 'findings'}`, detail: { text: 'Snoozed or suppressed' } });
  }

  said.push(...unreadable.map(({ row }) => row), ...also);
  if (found.length === 0 && said.length === 0) {
    said.push({ id: 'clear', mark: 'healthy', title: 'Nothing needs attention', detail: { text: 'Everything checked' } });
  }

  if (more > 0) {
    found.push({ id: 'more', mark: 'attention', title: `${grouped(more)} more ${more === 1 ? 'finding' : 'findings'}` });
  }

  const whole = reads.every(counted) && unreadable.every(({ denied }) => denied) && !said.some(({ id }) => id === 'cluster-more');
  return { found, said, count: total > 0 && whole ? total : undefined, retry };
}
