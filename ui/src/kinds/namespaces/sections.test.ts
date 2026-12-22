import type { DetailKvSection, DetailListSection, DetailSection, DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';
import { admitCell } from '@omniviewdev/runtime/ui/testing';
import { describe, expect, it, vi } from 'vitest';

import { namespaceSections, pluralOf } from './sections';
import type { FailingWorkload, KindCount, NamespaceLimits, NamespaceSummary } from './summary';
import type { LimitsRead, SummaryRead, SummaryStanding } from './useNamespaceSummary';

// What the page of a Namespace says of what it holds: the contents by kind, the workloads that need a look, a table for each quota and one for the limit ranges. What the backend could not read, or the person may not, is said in words and never as a zero.

const count = (kind: string, n: number, over: Partial<KindCount> = {}): KindCount => ({ type: `k8s:/${kind.toLowerCase()}s`, kind, state: 'ok', count: n, atLeast: false, ...over });
const unread = (kind: string, state: 'forbidden' | 'unavailable'): KindCount => ({ type: `k8s:/${kind.toLowerCase()}s`, kind, state, atLeast: false });
const failing = (name: string, over: Partial<FailingWorkload> = {}): FailingWorkload => ({ type: 'k8s:apps/deployments', kind: 'Deployment', name, severity: 'failing', reason: 'Unavailable', message: '0 of 2 replicas available', ...over });

function summary(over: Partial<NamespaceSummary> = {}): NamespaceSummary {
  return {
    namespace: 'shop',
    counts: [count('Pod', 12), count('Deployment', 0), count('Service', 3)],
    workloads: { state: 'ok', evaluated: 4, truncated: false, omitted: 0, failing: [], ...{} },
    ...over,
  };
}

const NO_LIMITS: NamespaceLimits = { namespace: 'shop', quotas: { state: 'ok', items: [] }, limitRanges: { state: 'ok', items: [] } };
const readLimits = (over: Partial<NamespaceLimits> = {}): LimitsRead => ({ kind: 'ready', limits: { ...NO_LIMITS, ...over } });

const retry = vi.fn();
const sections = (read: SummaryRead): readonly DetailSection[] => namespaceSections({ read, namespace: 'shop', retry, resolve: ({ kind, name, namespace }) => ({ page: kind.toLowerCase(), params: { namespace: namespace ?? '', name } }) });
const FOLLOWED: SummaryStanding = { following: true, asOf: Date.UTC(2026, 11, 20, 10), exhaustive: true };
const ready = (over: Partial<NamespaceSummary> = {}, standing: SummaryStanding = FOLLOWED, limits: LimitsRead = readLimits()): readonly DetailSection[] => sections({ kind: 'ready', summary: summary(over), standing, limits });
const byId = <T extends DetailSection>(list: readonly DetailSection[], id: string): T | undefined => list.find((section): section is T => section.id === id);
const textOf = (cell: { readonly kind: string; readonly text?: string } | undefined): string | undefined => (cell?.kind === 'text' ? cell.text : undefined);
const kvRows = (section: DetailKvSection | undefined) => section?.rows.map((row) => [row.label, textOf(row.cell)]);

describe('before there is an answer', () => {
  it('says that it is reading, and counts nothing', () => {
    const [section, ...rest] = sections({ kind: 'loading' });
    expect(rest).toEqual([]);
    expect(section).toMatchObject({ kind: 'list', id: 'contents', title: 'Contents', rows: [{ id: 'loading', title: { text: 'Reading what this Namespace holds' } }] });
    expect(section).not.toHaveProperty('count');
  });

  it('says that the person may not read it, with no Retry that cannot help', () => {
    expect(sections({ kind: 'denied' })[0]).toMatchObject({ rows: [{ id: 'denied' }] });
    expect(sections({ kind: 'denied' })[0] as DetailListSection).not.toHaveProperty('action');
  });

  it('says that the read failed, and offers Retry, which asks again', () => {
    const [section] = sections({ kind: 'failed' }) as [DetailListSection];
    expect(section.rows).toMatchObject([{ id: 'failed' }]);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('the contents', () => {
  it('lists the kinds the Namespace holds with how many, groups the thousands, and leaves out a kind that holds none', () => {
    const card = byId<DetailKvSection>(ready({ counts: [count('Pod', 12_345), count('Deployment', 0), count('Service', 1)] }), 'contents');
    expect(card).toMatchObject({ kind: 'kv', columns: 3 });
    expect(kvRows(card)).toEqual([['Pods', '12,345'], ['Services', '1']]);
  });

  it('says that a count is at least what was read, and says a kind that was not read in words and never as a zero', () => {
    const card = byId<DetailKvSection>(ready({ counts: [count('Pod', 5000, { atLeast: true }), unread('Secret', 'forbidden'), unread('Ingress', 'unavailable')] }), 'contents');
    expect(kvRows(card)).toEqual([['Pods', '5,000+'], ['Secrets', 'Not allowed'], ['Ingresses', "Couldn't read"]]);
  });

  it('says a count is exact only for an answer that is whole: otherwise it is a floor, as one the backend stopped reading is', () => {
    const rows = (standing: SummaryStanding) => byId<DetailKvSection>(ready({ counts: [count('Pod', 12), count('Service', 3)] }, standing), 'contents')?.rows.map((row) => textOf(row.cell));
    expect(rows(FOLLOWED)).toEqual(['12', '3']);
    expect(rows({ ...FOLLOWED, exhaustive: false })).toEqual(['12+', '3+']);
  });

  it('says that a Namespace holds nothing when every kind was read to its end and none has an object', () => {
    expect(byId<DetailListSection>(ready({ counts: [count('Pod', 0), count('Service', 0)] }), 'contents')).toMatchObject({ kind: 'list', rows: [{ id: 'empty', title: { text: 'Nothing in it' } }] });
  });

  it('keeps a kind whose count is only a floor as a row even at none, and does not say that the Namespace holds nothing for it: pages that held no object and did not end say nothing of there being none', () => {
    const list = ready({ counts: [count('Pod', 0), count('CronJob', 0, { atLeast: true })] });
    expect(kvRows(byId<DetailKvSection>(list, 'contents'))).toEqual([['CronJobs', '0+']]);
    expect(byId<DetailListSection>(ready({ counts: [count('Pod', 0)] }, { ...FOLLOWED, exhaustive: false }), 'contents')).toMatchObject({ kind: 'list', rows: [{ id: 'unconfirmed' }] });
    expect(byId<DetailListSection>(ready({ counts: [count('Pod', 0)] }, { ...FOLLOWED, exhaustive: false }), 'contents')?.rows[0]?.id).not.toBe('empty');
  });

  it('pluralizes the kinds the backend counts as the registry does', () => {
    expect(['Pod', 'Ingress', 'NetworkPolicy', 'ServiceAccount', 'HorizontalPodAutoscaler', 'PersistentVolumeClaim'].map(pluralOf)).toEqual(['Pods', 'Ingresses', 'NetworkPolicies', 'ServiceAccounts', 'HorizontalPodAutoscalers', 'PersistentVolumeClaims']);
  });
});

describe('the workloads that need a look', () => {
  const attention = (over: Partial<NamespaceSummary['workloads']>) => byId<DetailListSection>(ready({ workloads: { state: 'ok', evaluated: 4, truncated: false, omitted: 0, failing: [], ...over } }), 'attention');

  it('names each, as a link to its page with its state and why, and counts them for an answer that is whole', () => {
    const list = attention({ failing: [failing('api'), failing('db', { kind: 'StatefulSet', type: 'k8s:apps/statefulsets', severity: 'degraded', reason: 'PartiallyReady', message: '1 of 3 replicas ready' })] });
    expect(list?.count).toBe(2);
    expect(list?.rows).toEqual([
      {
        id: 'k8s:apps/deployments/api',
        title: { kind: 'ref', text: 'Deployment api', to: { page: 'deployment', params: { namespace: 'shop', name: 'api' } } },
        detail: 'Unavailable \u00b7 0 of 2 replicas available',
        meta: { kind: 'status', label: 'Failing', role: 'error' },
      },
      {
        id: 'k8s:apps/statefulsets/db',
        title: { kind: 'ref', text: 'StatefulSet db', to: { page: 'statefulset', params: { namespace: 'shop', name: 'db' } } },
        detail: 'PartiallyReady \u00b7 1 of 3 replicas ready',
        meta: { kind: 'status', label: 'Degraded', role: 'attention' },
      },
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
    const named = byId<DetailListSection>(ready({ workloads: { state: 'ok', evaluated: 4, truncated: false, omitted: 0, failing: [failing('api')] } }, partial), 'attention');
    expect(named?.count).toBeUndefined();
    expect(named?.rows.map((row) => row.id)).toEqual(['k8s:apps/deployments/api']);
  });

  it('is never an all-clear for kinds it did not read, and has no count: what it found is not how many there are', () => {
    for (const state of ['forbidden', 'unavailable'] as const) {
      const list = attention({ state, failing: [failing('api')] });
      expect(list?.count).toBeUndefined();
      expect(list?.rows.map((row) => row.id)).toEqual(['k8s:apps/deployments/api', 'unread']);
      const none = attention({ state });
      expect(none?.count).toBeUndefined();
      expect(none?.rows.map((row) => row.id)).toEqual(['unread']);
    }
  });

  it('says that more were read than shown, and that a kind had more than one read holds, and counts neither', () => {
    const list = attention({ truncated: true, omitted: 3, failing: [failing('api')] });
    expect(list?.count).toBeUndefined();
    expect(list?.rows.map((row) => row.id)).toEqual(['k8s:apps/deployments/api', 'omitted', 'truncated']);
    expect(list?.rows[1]).toMatchObject({ title: { text: 'And 3 more' } });
    expect(attention({ truncated: true })?.rows.map((row) => row.id)).toEqual(['truncated']);
  });

  it('names a workload as plain text when the plugin has no page for its kind: no link goes nowhere', () => {
    const none = namespaceSections({ read: { kind: 'ready', summary: summary({ workloads: { state: 'ok', evaluated: 1, truncated: false, omitted: 0, failing: [failing('api')] } }), standing: FOLLOWED, limits: readLimits() }, namespace: 'shop', retry, resolve: () => undefined });
    expect(byId<DetailListSection>(none, 'attention')?.rows[0]?.title).toEqual({ kind: 'ref', text: 'Deployment api' });
  });
});

describe('the quotas', () => {
  const quotas = (items: NamespaceLimits['quotas']['items']) => ready({}, FOLLOWED, readLimits({ quotas: { state: 'ok', items } })).filter((section): section is DetailTableSection<never> => section.kind === 'table' && section.id.startsWith('quota:'));
  const usage = (table: DetailTableSection<never> | undefined) => table?.rows.map((row) => table.columns.find((column) => column.id === 'usage')?.cell(row));
  const resource = (table: DetailTableSection<never> | undefined, at: number) => {
    const row = table?.rows[at];
    return row === undefined ? undefined : table?.columns.find((column) => column.id === 'resource')?.cell(row);
  };

  it('is a table for each quota, a row for each resource, with what is used as a meter of its fraction and the figures in words', () => {
    const [table, ...rest] = quotas([{ name: 'compute', scopes: ['NotTerminating'], resources: [{ name: 'pods', hard: '10', used: '4', ratio: 0.4 }, { name: 'requests.memory', hard: '1Gi', used: '512Mi', ratio: 0.5 }, { name: 'requests.cpu', hard: '2', used: '1900m', ratio: 0.95 }, { name: 'limits.cpu', hard: '1', used: '1', ratio: 1 }] }]);
    expect(rest).toEqual([]);
    expect(table).toMatchObject({ id: 'quota:compute', title: 'Quota compute' });
    expect(table?.columns.map((column) => column.header)).toEqual(['Resource', 'Used']);
    const thresholds = [{ at: 0.9, tone: 'warning' }, { at: 1, tone: 'error' }];
    expect(usage(table)).toEqual([
      { kind: 'ratio', value: 0.4, label: 'pods', text: '4 of 10 \u00b7 40%', thresholds },
      { kind: 'ratio', value: 0.5, label: 'requests.memory', text: '512 MiB of 1 GiB \u00b7 50%', thresholds },
      { kind: 'ratio', value: 0.95, label: 'requests.cpu', text: '1900m of 2 \u00b7 95%', thresholds },
      { kind: 'ratio', value: 1, label: 'limits.cpu', text: '1 of 1 \u00b7 100%', thresholds },
    ]);
    expect(resource(table, 0)).toEqual({ kind: 'text', text: 'pods', tip: 'pods \u00b7 applies to NotTerminating' });
    for (const cell of usage(table) ?? []) {
      expect(typeof admitCell(cell)).toBe('object');
    }
  });

  it('keeps a bar on its track for a quota that is over its limit, and says the real figures in the words beside it', () => {
    const [table] = quotas([{ name: 'a', scopes: [], resources: [{ name: 'pods', hard: '10', used: '15', ratio: 1.5 }] }]);
    expect(usage(table)).toEqual([expect.objectContaining({ kind: 'ratio', value: 1, text: '15 of 10 \u00b7 150%' })]);
  });

  it('says what is used of a quota that allows none in words, with no bar, and draws no table for a quota that limits nothing yet', () => {
    const [table, ...rest] = quotas([{ name: 'a', scopes: [], resources: [{ name: 'count/jobs', hard: '0', used: '2' }] }, { name: 'empty', scopes: [], resources: [] }]);
    expect(rest).toEqual([]);
    expect(usage(table)).toEqual([{ kind: 'text', text: '2 of 0' }]);
  });

  it('says that the quotas were not read, in words, when the person may not list them or the read failed', () => {
    for (const [state, title] of [['forbidden', "Can't read the resource quotas"], ['unavailable', "Couldn't read the resource quotas"]] as const) {
      const section = ready({}, FOLLOWED, readLimits({ quotas: { state, items: [] } })).find((candidate) => candidate.id === 'quotas');
      expect(section).toMatchObject({ kind: 'list', rows: [{ title: { text: title } }] });
      expect(section).not.toHaveProperty('count');
    }
  });
});

describe('the limit ranges', () => {
  const rowsOf = (table: DetailTableSection<never> | undefined) => table?.rows.map((row) => Object.fromEntries(table.columns.map((column) => [column.id, textOf(column.cell(row) as { kind: string; text?: string })])));

  it('is one table with a row for each resource a limit bounds, in the units of the page, and a dash where a limit says nothing', () => {
    const table = byId<DetailTableSection<never>>(ready({}, FOLLOWED, readLimits({ limitRanges: { state: 'ok', items: [{ name: 'defaults', limits: [
      { type: 'Container', max: { cpu: '1', memory: '512Mi' }, default: { cpu: '200m' }, maxLimitRequestRatio: { cpu: '4' } },
      { type: 'PersistentVolumeClaim', min: { storage: '1Gi' } },
    ] }] } })), 'limitranges');
    expect(table).toMatchObject({ title: 'Limit ranges' });
    expect(table?.columns.map((column) => column.id)).toEqual(['range', 'type', 'resource', 'min', 'max', 'default', 'defaultRequest', 'ratio']);
    expect(rowsOf(table)?.map((row) => [row.type, row.resource, row.min, row.max, row.default, row.ratio])).toEqual([
      ['Container', 'cpu', undefined, '1', '200m', '4'],
      ['Container', 'memory', undefined, '512 MiB', undefined, undefined],
      ['PersistentVolumeClaim', 'storage', '1 GiB', undefined, undefined, undefined],
    ]);
    const cell = table?.rows[1] === undefined ? undefined : table.columns.find((column) => column.id === 'min')?.cell(table.rows[1]);
    expect(cell).toEqual({ kind: 'none', reason: 'No min' });
  });

  it('has no Ratio column for limits that put no ratio between a limit and a request', () => {
    const table = byId<DetailTableSection<never>>(ready({}, FOLLOWED, readLimits({ limitRanges: { state: 'ok', items: [{ name: 'l', limits: [{ type: 'Pod', max: { cpu: '1' } }] }] } })), 'limitranges');
    expect(table?.columns.map((column) => column.id)).toEqual(['range', 'type', 'resource', 'min', 'max', 'default', 'defaultRequest']);
  });

  it('draws nothing for a Namespace with none, and says that they were not read when they were not', () => {
    expect(byId(ready(), 'limitranges')).toBeUndefined();
    expect(byId<DetailListSection>(ready({}, FOLLOWED, readLimits({ limitRanges: { state: 'forbidden', items: [] } })), 'limitranges')).toMatchObject({ kind: 'list', rows: [{ title: { text: "Can't read the limit ranges" } }] });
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
    expect(section).toMatchObject({ kind: 'list', id: 'quotas', title: 'Quotas and limit ranges', rows: [{ id: 'denied' }] });
    expect(section).not.toHaveProperty('action');
    expect(byId(ready({}, FOLLOWED, { kind: 'denied' }), 'contents')).toBeDefined();
  });

  it('says that the read failed, with Retry, which asks again, and is never a page of no quotas', () => {
    const [section, ...rest] = limitsOf({ kind: 'failed' }) as [DetailListSection];
    expect(rest).toEqual([]);
    expect(section.rows).toMatchObject([{ id: 'failed' }]);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('what is kept current', () => {
  const freshness = (standing: SummaryStanding) => byId<DetailListSection>(ready({}, standing), 'freshness');

  it('says which of the answer follows the Namespace and which is read once: the counts and the workloads follow, the quotas and the limit ranges are read when the page opens', () => {
    expect(freshness(FOLLOWED)).toMatchObject({
      kind: 'list',
      title: 'Last read',
      rows: [
        { id: 'followed', title: { text: 'Counts and workloads' }, detail: 'Kept current as objects in this Namespace change.', meta: { kind: 'age', at: FOLLOWED.asOf } },
        { id: 'read', title: { text: 'Quotas and limit ranges' }, detail: 'Read when this page opened. Refresh to read them again.' },
      ],
    });
    expect(freshness(FOLLOWED)).not.toHaveProperty('count');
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
