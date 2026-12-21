import { describe, expect, it, vi } from 'vitest';

import type { OverviewCard, OverviewList, OverviewTable, OverviewSection } from '../detail/overview';

import { namespaceSections, pluralOf } from './sections';
import type { FailingWorkload, KindCount, NamespaceLimits, NamespaceSummary } from './summary';
import type { LimitsRead, SummaryRead, SummaryStanding } from './useNamespaceSummary';

// What the page of a Namespace says of what it holds: the contents by kind, the workloads that need a look, a table for each quota and one for the limit ranges. What the backend could not read, or the person may not, is said in words and is never a zero.

const count = (kind: string, n: number, over: Partial<KindCount> = {}): KindCount => ({ type: `k8s:/${kind.toLowerCase()}s`, kind, state: 'ok', count: n, atLeast: false, ...over });
const unread = (kind: string, state: 'forbidden' | 'unavailable'): KindCount => ({ type: `k8s:/${kind.toLowerCase()}s`, kind, state, atLeast: false });
const failing = (name: string, over: Partial<FailingWorkload> = {}): FailingWorkload => ({ type: 'k8s:apps/deployments', kind: 'Deployment', name, severity: 'failing', reason: 'Unavailable', message: '0 of 2 replicas available', ...over });

function summary(over: Partial<NamespaceSummary> = {}): NamespaceSummary {
  return {
    namespace: 'shop',
    counts: [count('Pod', 12), count('Deployment', 0), count('Service', 3)],
    workloads: { state: 'ok', evaluated: 4, truncated: false, omitted: 0, failing: [] },
    ...over,
  };
}

const NO_LIMITS: NamespaceLimits = { namespace: 'shop', quotas: { state: 'ok', items: [] }, limitRanges: { state: 'ok', items: [] } };
const readLimits = (over: Partial<NamespaceLimits> = {}): LimitsRead => ({ kind: 'ready', limits: { ...NO_LIMITS, ...over } });

const retry = vi.fn();
const sections = (read: SummaryRead): readonly OverviewSection[] => namespaceSections({ read, namespace: 'shop', retry });
const FOLLOWED: SummaryStanding = { following: true, asOf: Date.UTC(2026, 11, 20, 10), exhaustive: true };
const ready = (over: Partial<NamespaceSummary> = {}, standing: SummaryStanding = FOLLOWED, limits: LimitsRead = readLimits()): readonly OverviewSection[] => sections({ kind: 'ready', summary: summary(over), standing, limits });
const byId = <T extends OverviewSection>(list: readonly OverviewSection[], id: string): T | undefined => list.find((section): section is T => section.id === id);
const textOf = (cell: { readonly kind: string; readonly text?: string } | undefined): string | undefined => (cell?.kind === 'text' ? cell.text : undefined);

describe('before there is an answer', () => {
  it('says that it is reading, and counts nothing', () => {
    const [section, ...rest] = sections({ kind: 'loading' });
    expect(rest).toEqual([]);
    expect(section).toMatchObject({ kind: 'list', id: 'contents', title: 'Contents', count: null, rows: [{ id: 'loading', title: { text: 'Reading what this Namespace holds' } }] });
  });

  it('says that the person may not read it, with no Retry that cannot help', () => {
    expect(sections({ kind: 'denied' })[0]).toMatchObject({ rows: [{ id: 'denied' }] });
    expect(sections({ kind: 'denied' })[0] as OverviewList).not.toHaveProperty('action');
  });

  it('says that the read failed, and offers Retry, which asks again', () => {
    const [section] = sections({ kind: 'failed' }) as [OverviewList];
    expect(section.rows).toMatchObject([{ id: 'failed' }]);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('the contents', () => {
  it('lists the kinds the Namespace holds with how many, groups the thousands, and leaves out a kind that holds none', () => {
    const card = byId<OverviewCard>(ready({ counts: [count('Pod', 12_345), count('Deployment', 0), count('Service', 1)] }), 'contents');
    expect(card).toMatchObject({ kind: 'card', columns: 3 });
    expect(card?.rows.map((row) => [row.label, textOf(row.value)])).toEqual([['Pods', '12,345'], ['Services', '1']]);
  });

  it('says that a count is at least what was read, and says a kind that was not read in words and never as a zero', () => {
    const card = byId<OverviewCard>(ready({ counts: [count('Pod', 5000, { atLeast: true }), unread('Secret', 'forbidden'), unread('Ingress', 'unavailable')] }), 'contents');
    expect(card?.rows.map((row) => [row.label, textOf(row.value)])).toEqual([['Pods', '5,000+'], ['Secrets', 'Not allowed'], ['Ingresses', "Couldn't read"]]);
  });

  it('says a count is exact only for an answer that is whole: otherwise it is a floor, as one the backend stopped reading is', () => {
    const rows = (standing: SummaryStanding) => byId<OverviewCard>(ready({ counts: [count('Pod', 12), count('Service', 3)] }, standing), 'contents')?.rows.map((row) => textOf(row.value));
    expect(rows(FOLLOWED)).toEqual(['12', '3']);
    expect(rows({ ...FOLLOWED, exhaustive: false })).toEqual(['12+', '3+']);
  });

  it('says that a Namespace holds nothing when every kind was read to its end and none has an object', () => {
    expect(byId<OverviewList>(ready({ counts: [count('Pod', 0), count('Service', 0)] }), 'contents')).toMatchObject({ kind: 'list', rows: [{ id: 'empty', title: { text: 'Nothing in it' } }] });
  });

  it('keeps a kind whose count is only a floor as a row even at none, and does not say that the Namespace holds nothing for it: pages that held no object and did not end say nothing of there being none', () => {
    const list = ready({ counts: [count('Pod', 0), count('CronJob', 0, { atLeast: true })] });
    expect(byId<OverviewCard>(list, 'contents')?.rows.map((row) => [row.label, textOf(row.value)])).toEqual([['CronJobs', '0+']]);
    expect(byId<OverviewList>(ready({ counts: [count('Pod', 0)] }, { ...FOLLOWED, exhaustive: false }), 'contents')).toMatchObject({ kind: 'list', rows: [{ id: 'unconfirmed' }] });
    expect(byId<OverviewList>(ready({ counts: [count('Pod', 0)] }, { ...FOLLOWED, exhaustive: false }), 'contents')?.rows[0]?.id).not.toBe('empty');
  });

  it('pluralizes the kinds the backend counts as the registry does', () => {
    expect(['Pod', 'Ingress', 'NetworkPolicy', 'ServiceAccount', 'HorizontalPodAutoscaler', 'PersistentVolumeClaim'].map(pluralOf)).toEqual(['Pods', 'Ingresses', 'NetworkPolicies', 'ServiceAccounts', 'HorizontalPodAutoscalers', 'PersistentVolumeClaims']);
  });
});

describe('the workloads that need a look', () => {
  const attention = (over: Partial<NamespaceSummary['workloads']>) => byId<OverviewList>(ready({ workloads: { state: 'ok', evaluated: 4, truncated: false, omitted: 0, failing: [], ...over } }), 'attention');

  it('names each, as a link to its page with its state and why, and counts them for an answer that is whole', () => {
    const list = attention({ failing: [failing('api'), failing('db', { kind: 'StatefulSet', type: 'k8s:apps/statefulsets', severity: 'degraded', reason: 'PartiallyReady', message: '1 of 3 replicas ready' })] });
    expect(list?.count).toBe(2);
    expect(list?.rows).toEqual([
      { id: 'k8s:apps/deployments/api', title: { kind: 'ref', ref: { kind: 'Deployment', name: 'api', namespace: 'shop' }, text: 'Deployment api' }, detail: 'Unavailable \u00b7 0 of 2 replicas available', meta: { kind: 'status', word: 'Failing', role: 'error' } },
      { id: 'k8s:apps/statefulsets/db', title: { kind: 'ref', ref: { kind: 'StatefulSet', name: 'db', namespace: 'shop' }, text: 'StatefulSet db' }, detail: 'PartiallyReady \u00b7 1 of 3 replicas ready', meta: { kind: 'status', word: 'Degraded', role: 'attention' } },
    ]);
  });

  it('says that every workload is running as it should only when it read them all, and says nothing for a Namespace with none', () => {
    expect(attention({})).toMatchObject({ count: 0, rows: [{ id: 'clear', title: { text: 'Every workload is running as it should' }, detail: '4 workloads read in shop.' }] });
    expect(attention({ evaluated: 1 })?.rows[0]?.detail).toBe('1 workload read in shop.');
    expect(attention({ evaluated: 0 })).toBeUndefined();
  });

  it('says no all-clear from a read that is not whole, and does not count what it names: what it found is not how many there are', () => {
    const partial = { ...FOLLOWED, exhaustive: false };
    expect(byId(ready({}, partial), 'attention')).toBeUndefined();
    const named = byId<OverviewList>(ready({ workloads: { state: 'ok', evaluated: 4, truncated: false, omitted: 0, failing: [failing('api')] } }, partial), 'attention');
    expect(named?.count).toBeNull();
    expect(named?.rows.map((row) => row.id)).toEqual(['k8s:apps/deployments/api']);
  });

  it('is never an all-clear for kinds it did not read, and has no count: what it found is not how many there are', () => {
    for (const state of ['forbidden', 'unavailable'] as const) {
      const list = attention({ state, failing: [failing('api')] });
      expect(list?.count).toBeNull();
      expect(list?.rows.map((row) => row.id)).toEqual(['k8s:apps/deployments/api', 'unread']);
      const none = attention({ state });
      expect(none?.count).toBeNull();
      expect(none?.rows.map((row) => row.id)).toEqual(['unread']);
    }
  });

  it('says that more were read than shown, and that a kind had more than one read holds, and counts neither', () => {
    const list = attention({ truncated: true, omitted: 3, failing: [failing('api')] });
    expect(list?.count).toBeNull();
    expect(list?.rows.map((row) => row.id)).toEqual(['k8s:apps/deployments/api', 'omitted', 'truncated']);
    expect(list?.rows[1]).toMatchObject({ title: { text: 'And 3 more' } });
    expect(attention({ truncated: true })?.rows.map((row) => row.id)).toEqual(['truncated']);
  });
});

describe('the quotas', () => {
  const quotas = (items: NamespaceLimits['quotas']['items']) => ready({}, FOLLOWED, readLimits({ quotas: { state: 'ok', items } })).filter((section): section is OverviewTable => section.kind === 'table' && section.id.startsWith('quota:'));

  it('is a table for each quota, a row for each resource, with what is used as a meter of its fraction and the figures in words', () => {
    const [table, ...rest] = quotas([{ name: 'compute', scopes: ['NotTerminating'], resources: [{ name: 'pods', hard: '10', used: '4', ratio: 0.4 }, { name: 'requests.memory', hard: '1Gi', used: '512Mi', ratio: 0.5 }, { name: 'requests.cpu', hard: '2', used: '1900m', ratio: 0.95 }, { name: 'limits.cpu', hard: '1', used: '1', ratio: 1 }] }]);
    expect(rest).toEqual([]);
    expect(table).toMatchObject({ id: 'quota:compute', title: 'Quota compute', columns: [{ header: 'Resource' }, { header: 'Used' }] });
    expect(table?.rows.map((row) => row.cells.usage)).toEqual([
      { kind: 'meter', label: 'pods', ratio: 0.4, valueText: '4 of 10 \u00b7 40%' },
      { kind: 'meter', label: 'requests.memory', ratio: 0.5, valueText: '512 MiB of 1 GiB \u00b7 50%' },
      { kind: 'meter', label: 'requests.cpu', ratio: 0.95, valueText: '1900m of 2 \u00b7 95%', tone: 'warning' },
      { kind: 'meter', label: 'limits.cpu', ratio: 1, valueText: '1 of 1 \u00b7 100%', tone: 'error' },
    ]);
    expect(table?.rows[0]?.cells.resource).toEqual({ kind: 'text', text: 'pods', tip: 'pods \u00b7 applies to NotTerminating' });
  });

  it('says what is used of a quota that allows none in words, with no bar, and draws no table for a quota that limits nothing yet', () => {
    const [table, ...rest] = quotas([{ name: 'a', scopes: [], resources: [{ name: 'count/jobs', hard: '0', used: '2' }] }, { name: 'empty', scopes: [], resources: [] }]);
    expect(rest).toEqual([]);
    expect(table?.rows[0]?.cells.usage).toEqual({ kind: 'text', text: '2 of 0' });
  });

  it('says that the quotas were not read, in words, when the person may not list them or the read failed', () => {
    for (const [state, title] of [['forbidden', "Can't read the resource quotas"], ['unavailable', "Couldn't read the resource quotas"]] as const) {
      expect(ready({}, FOLLOWED, readLimits({ quotas: { state, items: [] } })).find((section) => section.id === 'quotas')).toMatchObject({ kind: 'list', count: null, rows: [{ title: { text: title } }] });
    }
  });
});

describe('the limit ranges', () => {
  it('is one table with a row for each resource a limit bounds, in the units of the page, and a dash where a limit says nothing', () => {
    const table = byId<OverviewTable>(ready({}, FOLLOWED, readLimits({ limitRanges: { state: 'ok', items: [{ name: 'defaults', limits: [
      { type: 'Container', max: { cpu: '1', memory: '512Mi' }, default: { cpu: '200m' }, maxLimitRequestRatio: { cpu: '4' } },
      { type: 'PersistentVolumeClaim', min: { storage: '1Gi' } },
    ] }] } })), 'limitranges');
    expect(table).toMatchObject({ title: 'Limit ranges' });
    expect(table?.columns.map((column) => column.id)).toEqual(['range', 'type', 'resource', 'min', 'max', 'default', 'defaultRequest', 'ratio']);
    expect(table?.rows.map((row) => [row.id, textOf(row.cells.type), textOf(row.cells.resource), textOf(row.cells.min), textOf(row.cells.max), textOf(row.cells.default), textOf(row.cells.ratio)])).toEqual([
      ['defaults/Container/cpu', 'Container', 'cpu', undefined, '1', '200m', '4'],
      ['defaults/Container/memory', 'Container', 'memory', undefined, '512 MiB', undefined, undefined],
      ['defaults/PersistentVolumeClaim/storage', 'PersistentVolumeClaim', 'storage', '1 GiB', undefined, undefined, undefined],
    ]);
  });

  it('has no Ratio column for limits that put no ratio between a limit and a request', () => {
    const table = byId<OverviewTable>(ready({}, FOLLOWED, readLimits({ limitRanges: { state: 'ok', items: [{ name: 'l', limits: [{ type: 'Pod', max: { cpu: '1' } }] }] } })), 'limitranges');
    expect(table?.columns.map((column) => column.id)).toEqual(['range', 'type', 'resource', 'min', 'max', 'default', 'defaultRequest']);
  });

  it('draws nothing for a Namespace with none, and says that they were not read when they were not', () => {
    expect(byId(ready(), 'limitranges')).toBeUndefined();
    expect(byId<OverviewList>(ready({}, FOLLOWED, readLimits({ limitRanges: { state: 'forbidden', items: [] } })), 'limitranges')).toMatchObject({ kind: 'list', count: null, rows: [{ title: { text: "Can't read the limit ranges" } }] });
  });
});

describe('the quotas and limit ranges, which are a read of their own', () => {
  const limitsOf = (limits: LimitsRead) => ready({}, FOLLOWED, limits).filter((section) => section.id !== 'contents' && section.id !== 'attention' && section.id !== 'freshness');

  it('draws the rest of the page while they are on its way, and nothing of them', () => {
    expect(limitsOf({ kind: 'loading' })).toEqual([]);
    expect(byId(ready({}, FOLLOWED, { kind: 'loading' }), 'contents')).toBeDefined();
  });

  it('says that the person may not read them, once, without a Retry that cannot help, and the rest of the page is still drawn', () => {
    const [section, ...rest] = limitsOf({ kind: 'denied' });
    expect(rest).toEqual([]);
    expect(section).toMatchObject({ kind: 'list', id: 'quotas', title: 'Quotas and limit ranges', count: null, rows: [{ id: 'denied' }] });
    expect(section).not.toHaveProperty('action');
    expect(byId(ready({}, FOLLOWED, { kind: 'denied' }), 'contents')).toBeDefined();
  });

  it('says that the read failed, with Retry, which asks again, and is never a page of no quotas', () => {
    const [section, ...rest] = limitsOf({ kind: 'failed' }) as [OverviewList];
    expect(rest).toEqual([]);
    expect(section.rows).toMatchObject([{ id: 'failed' }]);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('what is kept current', () => {
  const freshness = (standing: SummaryStanding) => byId<OverviewList>(ready({}, standing), 'freshness');

  it('says which of the answer follows the Namespace and which is read once: the counts and the workloads follow, the quotas and the limit ranges are read when the page opens', () => {
    expect(freshness(FOLLOWED)).toMatchObject({
      kind: 'list',
      title: 'Last read',
      count: null,
      rows: [
        { id: 'followed', title: { text: 'Counts and workloads' }, detail: 'Kept current as objects in this Namespace change.', meta: { kind: 'moment', at: FOLLOWED.asOf } },
        { id: 'read', title: { text: 'Quotas and limit ranges' }, detail: 'Read when this page opened. Refresh to read them again.' },
      ],
    });
  });

  it('says that an answer the host does not keep current is the cluster\'s word as of its last read, and is never drawn as current', () => {
    const [followed, read] = freshness({ ...FOLLOWED, following: false })?.rows ?? [];
    expect(followed?.detail).toBe('Not kept current: this is what the cluster said at the last read. Refresh to read again.');
    expect(read?.detail).toBe('Read when this page opened. Refresh to read them again.');
  });

  it('dates the read only when the host says when it last confirmed the answer', () => {
    const [followed, read] = freshness({ ...FOLLOWED, asOf: undefined })?.rows ?? [];
    expect(followed).not.toHaveProperty('meta');
    expect(read).not.toHaveProperty('meta');
  });

  it('is drawn for an answer and for no placeholder: while the read is on its way, refused or failed, nothing is said to be current', () => {
    for (const read of [{ kind: 'loading' }, { kind: 'denied' }, { kind: 'failed' }] as const) {
      expect(byId(sections(read), 'freshness')).toBeUndefined();
    }
  });
});

it('draws the sections in the order of the design: the contents, what needs attention, the quotas, the limit ranges and what was kept current', () => {
  const list = ready(
    { workloads: { state: 'ok', evaluated: 1, truncated: false, omitted: 0, failing: [failing('api')] } },
    FOLLOWED,
    readLimits({
      quotas: { state: 'ok', items: [{ name: 'q', scopes: [], resources: [{ name: 'pods', hard: '1', used: '0', ratio: 0 }] }] },
      limitRanges: { state: 'ok', items: [{ name: 'l', limits: [{ type: 'Pod', max: { cpu: '1' } }] }] },
    }),
  );
  expect(list.map((section) => [section.id, section.priority])).toEqual([['contents', 15], ['attention', 16], ['quota:q', 17], ['limitranges', 18], ['freshness', 19]]);
});
