import type { DetailFact, DetailValue, ObjectRef, OverviewCard, OverviewList, OverviewListRow, OverviewSection, OverviewTable, OverviewTableRow, TableCell } from '../detail/overview';
import { bytesText } from '../fields';
import { quantityOf } from '../quantity';

import type { FailingWorkload, KindCount, LimitRange, NamespaceLimits, NamespaceSummary, PartState, Quota, QuotaResource } from './summary';
import type { LimitsRead, SummaryRead, SummaryStanding } from './useNamespaceSummary';

// What the page of a Namespace says of what it holds, as typed sections of its Overview (`../detail/overview.ts`): the contents by kind, the workloads that need a look, each quota with what is used of it, and the limit ranges. Pure: the page's hook gives it what the
// backend answered (`./summary.ts`) and the one generic view draws what it returns. Nothing is derived here from other objects; the figures are the backend's, and a part the user may not read, or that could not be read, says so in its own words and is never a zero.

/** After the Details card (10), in the main column. */
const CONTENTS = 15;
const ATTENTION = 16;
const QUOTAS = 17;
const LIMITS = 18;
const FRESHNESS = 19;

const say = (id: string, title: string, detail: string, meta?: DetailValue): OverviewListRow => ({ id, title: { kind: 'text', text: title }, detail, ...(meta === undefined ? {} : { meta }) });

const grouped = (n: number): string => n.toLocaleString('en-US');

/** `Pod` is `Pods`, `Ingress` is `Ingresses`, `NetworkPolicy` is `NetworkPolicies`: the registry's own plural for every kind the backend counts. */
export function pluralOf(kind: string): string {
  if (/[^aeiou]y$/u.test(kind)) {
    return `${kind.slice(0, -1)}ies`;
  }

  return /(?:s|x|ch|sh)$/u.test(kind) ? `${kind}es` : `${kind}s`;
}

export type NamespaceSectionsInput = {
  readonly read: SummaryRead;
  /** The Namespace's name: where the workloads are. */
  readonly namespace: string;
  readonly retry: () => void;
};

/** One placeholder says what has not been read, so that the page does not move when it is. */
function placeholder(row: OverviewListRow, action?: OverviewList['action']): OverviewList {
  return { kind: 'list', id: 'contents', title: 'Contents', priority: CONTENTS, count: null, rows: [row], ...(action === undefined ? {} : { action }) };
}

/** The sections of the Overview for what the read says, in the order the design gives them. */
export function namespaceSections({ read, namespace, retry }: NamespaceSectionsInput): readonly OverviewSection[] {
  switch (read.kind) {
    case 'loading':
      return [placeholder(say('loading', 'Reading what this Namespace holds', 'Counting its objects and looking at its workloads and quotas.'))];
    case 'denied':
      return [placeholder(say('denied', "Can't read what this Namespace holds", 'You are not allowed to read it.'))];
    case 'failed':
      return [placeholder(say('failed', "Couldn't read what this Namespace holds", 'Asking again may help.'), { label: 'Retry', onSelect: retry })];
    case 'ready':
      break;
  }

  const { summary, standing, limits } = read;
  const sections: ReadonlyArray<OverviewSection | undefined> = [
    contentsSection(summary.counts, standing.exhaustive),
    attentionSection(summary, namespace, standing.exhaustive),
    ...limitsSections(limits, retry),
    freshnessSection(standing),
  ];
  return sections.filter((section): section is OverviewSection => section !== undefined);
}

/** The quotas and the limit ranges, from the read of their own. While it is on its way nothing is drawn; a refusal or a failure is said once for both, and Retry asks for both again. */
function limitsSections(limits: LimitsRead, retry: () => void): readonly OverviewSection[] {
  const base = { kind: 'list', id: 'quotas', title: 'Quotas and limit ranges', priority: QUOTAS, count: null } as const;
  switch (limits.kind) {
    case 'loading':
      return [];
    case 'denied':
      return [{ ...base, rows: [say('denied', "Can't read the quotas and limit ranges", 'You are not allowed to read them.')] }];
    case 'failed':
      return [{ ...base, rows: [say('failed', "Couldn't read the quotas and limit ranges", 'Asking again may help.')], action: { label: 'Retry', onSelect: retry } }];
    case 'ready':
      return [...quotaSections(limits.limits.quotas), limitRangeSection(limits.limits.limitRanges)].filter((section): section is OverviewSection => section !== undefined);
  }
}

/**
 * What of the answer is kept current and what is not, as a mark of its own: the counts and the workloads follow the objects of the Namespace when the host watches the kinds it counts, and are the cluster's word as of the last read when it does
 * not; the quotas and the limit ranges are never followed, so they are what the cluster said when the page opened or when a person last asked again. It says so and keeps no timer: a moment is an instant the page keeps current by its own clock.
 */
function freshnessSection({ following, asOf }: SummaryStanding): OverviewList {
  const when: DetailValue | undefined = asOf === undefined ? undefined : { kind: 'moment', at: asOf };
  return {
    kind: 'list',
    id: 'freshness',
    title: 'Last read',
    priority: FRESHNESS,
    count: null,
    rows: [
      say('followed', 'Counts and workloads', following ? 'Kept current as objects in this Namespace change.' : 'Not kept current: this is what the cluster said at the last read. Refresh to read again.', when),
      say('read', 'Quotas and limit ranges', 'Read when this page opened. Refresh to read them again.'),
    ],
  };
}

// --- the contents -----------------------------------------------------------------------------------------------------------------------------------------------------

/** A count is exact only when the read is whole and the backend does not say it stopped reading pages; otherwise it is a floor, and says so with the `+` the backend's own `atLeast` has. */
function countText({ state, count, atLeast }: KindCount, exhaustive: boolean): string {
  switch (state) {
    case 'forbidden':
      return 'Not allowed';
    case 'unavailable':
      return "Couldn't read";
    case 'ok':
      return `${grouped(count ?? 0)}${atLeast || !exhaustive ? '+' : ''}`;
  }
}

/** The kinds the Namespace holds, one row each with how many. A kind with none is not a row; one that was not read is, in words and never as a zero. */
function contentsSection(counts: readonly KindCount[], exhaustive: boolean): OverviewCard | OverviewList {
  // A kind with none is not a row. A kind whose count is a floor is one even when the floor is none (`0+`): pages that held no object and did not end say nothing of there being none.
  const shown = counts.filter((entry) => entry.state !== 'ok' || entry.atLeast || (entry.count ?? 0) > 0);
  if (shown.length === 0) {
    // An empty Namespace is said only from a read that is whole.
    return exhaustive
      ? placeholder(say('empty', 'Nothing in it', 'This Namespace holds none of the kinds counted here.'))
      : placeholder(say('unconfirmed', 'Nothing was counted', 'The read is not whole, so this does not say that the Namespace holds nothing.'));
  }

  const rows: readonly DetailFact[] = shown.map((entry) => ({ id: entry.type, label: pluralOf(entry.kind), value: { kind: 'text', text: countText(entry, exhaustive) } }));
  return { kind: 'card', id: 'contents', title: 'Contents', priority: CONTENTS, columns: 3, labelWidth: 160, rows };
}

// --- the workloads that need a look -----------------------------------------------------------------------------------------------------------------------------------

function failingRow(workload: FailingWorkload, namespace: string): OverviewListRow {
  const ref: ObjectRef = { kind: workload.kind, name: workload.name, namespace };
  return {
    id: `${workload.type}/${workload.name}`,
    title: { kind: 'ref', ref, text: `${workload.kind} ${workload.name}` },
    detail: workload.message === '' ? workload.reason : `${workload.reason} \u00b7 ${workload.message}`,
    meta: workload.severity === 'failing' ? { kind: 'status', word: 'Failing', role: 'error' } : { kind: 'status', word: 'Degraded', role: 'attention' },
  };
}

const UNREAD: Readonly<Record<Exclude<PartState, 'ok'>, (namespace: string) => string>> = {
  forbidden: (namespace) => `You may not list every kind of workload in ${namespace}, so one that is failing may not show here.`,
  unavailable: () => 'A read of the cluster failed, so one that is failing may not show here.',
};

/** The workloads that cannot run or run short, from the backend's verdicts. It says what it did not read and is never an all-clear for a part it did not see. */
function attentionSection(summary: NamespaceSummary, namespace: string, exhaustive: boolean): OverviewList | undefined {
  const { workloads } = summary;
  const rows = workloads.failing.map((workload) => failingRow(workload, namespace));
  const named = rows.length;
  if (workloads.omitted > 0) {
    rows.push(say('omitted', `And ${grouped(workloads.omitted)} more`, 'Only the first are named.'));
  }

  if (workloads.state !== 'ok') {
    rows.push(say('unread', 'Some workloads were not read', UNREAD[workloads.state](namespace)));
  } else if (workloads.truncated) {
    rows.push(say('truncated', 'More workloads than were read', 'A kind had more workloads than one read holds, so one that is failing may not show here.'));
  }

  const base = { kind: 'list', id: 'attention', title: 'Needs attention', priority: ATTENTION } as const;
  if (rows.length === 0) {
    // Whole, and nothing to say: a Namespace with no workload has nothing to say of them, and one with workloads says that they are as they should be. An all-clear is said only from a read that is whole: one that is not says nothing.
    return workloads.evaluated === 0 || !exhaustive ? undefined : { ...base, count: 0, rows: [say('clear', 'Every workload is running as it should', `${grouped(workloads.evaluated)} ${workloads.evaluated === 1 ? 'workload' : 'workloads'} read in ${namespace}.`)] };
  }

  // The heading counts the ones named, and only for an answer that is whole: a count of what was read is not the count of what needs attention.
  return { ...base, count: exhaustive && workloads.state === 'ok' && !workloads.truncated ? named : null, rows };
}

// --- the quotas -------------------------------------------------------------------------------------------------------------------------------------------------------

/** A size is said in the units of the rest of the page; a count, and a quantity of cores, as the API says it. */
function quantityText(resource: string, value: string): string {
  const bytes = /(?:memory|storage)$/u.test(resource) ? quantityOf(value) : undefined;
  return bytes === undefined ? value : bytesText(bytes);
}

const percent = (ratio: number): string => `${Math.round(ratio * 100).toLocaleString('en-US')}%`;

/** A quota near its limit is a warning and one that is spent is an error; the figures beside the bar say the same in words. */
const toneOf = (ratio: number): 'warning' | 'error' | undefined => (ratio >= 1 ? 'error' : ratio >= 0.9 ? 'warning' : undefined);

function quotaRow(quota: Quota, resource: QuotaResource): OverviewTableRow {
  const used = quantityText(resource.name, resource.used);
  const hard = quantityText(resource.name, resource.hard);
  const tip = quota.scopes.length === 0 ? resource.name : `${resource.name} \u00b7 applies to ${quota.scopes.join(', ')}`;
  const { ratio } = resource;
  const usage: TableCell =
    ratio === undefined
      ? { kind: 'text', text: `${used} of ${hard}` }
      : { kind: 'meter', label: resource.name, ratio, valueText: `${used} of ${hard} \u00b7 ${percent(ratio)}`, ...(toneOf(ratio) === undefined ? {} : { tone: toneOf(ratio) }) };
  return { id: `${quota.name}/${resource.name}`, cells: { resource: { kind: 'text', text: resource.name, tip }, usage } };
}

const PART_SAID: Readonly<Record<Exclude<PartState, 'ok'>, readonly [title: string, detail: string]>> = {
  forbidden: ["Can't read", 'You are not allowed to list them.'],
  unavailable: ["Couldn't read", 'The read failed; refresh to read it again.'],
};

function quotaSections({ state, items }: NamespaceLimits['quotas']): readonly OverviewSection[] {
  if (state !== 'ok') {
    const [title, detail] = PART_SAID[state];
    return [{ kind: 'list', id: 'quotas', title: 'Resource quotas', priority: QUOTAS, count: null, rows: [say('unread', `${title} the resource quotas`, detail)] }];
  }

  return items.flatMap((quota): readonly OverviewTable[] =>
    quota.resources.length === 0
      ? []
      : [
          {
            kind: 'table',
            id: `quota:${quota.name}`,
            title: `Quota ${quota.name}`,
            priority: QUOTAS,
            columns: [{ id: 'resource', header: 'Resource' }, { id: 'usage', header: 'Used' }],
            rows: quota.resources.map((resource) => quotaRow(quota, resource)),
          },
        ],
  );
}

// --- the limit ranges -------------------------------------------------------------------------------------------------------------------------------------------------

const LIMIT_COLUMNS: OverviewTable['columns'] = [
  { id: 'range', header: 'Name' },
  { id: 'type', header: 'Applies to', width: 184 },
  { id: 'resource', header: 'Resource', width: 96 },
  { id: 'min', header: 'Min', width: 80, align: 'end' },
  { id: 'max', header: 'Max', width: 80, align: 'end' },
  { id: 'default', header: 'Default', width: 80, align: 'end' },
  { id: 'defaultRequest', header: 'Request', width: 80, align: 'end' },
];

/** The ratio a limit may put between a limit and a request is rare: its column is there only for a table that has one. */
const RATIO_COLUMN: OverviewTable['columns'][number] = { id: 'ratio', header: 'Ratio', width: 72, align: 'end' };

/** One row for each resource a limit bounds: what it says of the resource, and a dash where it says nothing. */
function limitRows(range: LimitRange): readonly OverviewTableRow[] {
  return range.limits.flatMap((limit) => {
    const resources = [...new Set([limit.min, limit.max, limit.default, limit.defaultRequest, limit.maxLimitRequestRatio].flatMap((bounds) => Object.keys(bounds ?? {})))].sort();
    return resources.map((resource): OverviewTableRow => {
      const at = (id: string, bounds: Readonly<Record<string, string>> | undefined, words: (value: string) => string): Record<string, TableCell> => {
        const value = bounds?.[resource];
        return value === undefined ? {} : { [id]: { kind: 'text', text: words(value) } };
      };
      const quantity = (value: string): string => quantityText(resource, value);
      return {
        id: `${range.name}/${limit.type}/${resource}`,
        cells: {
          range: { kind: 'text', text: range.name },
          type: { kind: 'text', text: limit.type },
          resource: { kind: 'text', text: resource },
          ...at('min', limit.min, quantity),
          ...at('max', limit.max, quantity),
          ...at('default', limit.default, quantity),
          ...at('defaultRequest', limit.defaultRequest, quantity),
          // A ratio is a number of times, not a quantity of the resource.
          ...at('ratio', limit.maxLimitRequestRatio, (value) => value),
        },
      };
    });
  });
}

function limitRangeSection({ state, items }: NamespaceLimits['limitRanges']): OverviewSection | undefined {
  if (state !== 'ok') {
    const [title, detail] = PART_SAID[state];
    return { kind: 'list', id: 'limitranges', title: 'Limit ranges', priority: LIMITS, count: null, rows: [say('unread', `${title} the limit ranges`, detail)] };
  }

  const rows = items.flatMap(limitRows);
  const columns = rows.some((row) => row.cells.ratio !== undefined) ? [...LIMIT_COLUMNS, RATIO_COLUMN] : LIMIT_COLUMNS;
  return rows.length === 0 ? undefined : { kind: 'table', id: 'limitranges', title: 'Limit ranges', priority: LIMITS, columns, rows };
}
