import type { DetailKvSection, DetailListSection, DetailSection, DetailTableSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import { admitCell } from '@omniviewdev/runtime/ui/testing';
import { describe, expect, it, vi } from 'vitest';

import type { Attention, AttentionRow } from '../attention/model';

import type { ClusterRow, OverviewModel, WorkloadRow } from './model';
import { overviewView } from './view';

// The overview as the host draws it (the contribution contract's `DetailView`), from the overview as data: the header's chip and facts, the Overview tab's three sections. The model says what each section holds; this says which cell
// each row has, and nothing else: the host checks and draws the cells.

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

const FOUND: readonly AttentionRow[] = [
  { id: 'finding:api-1', mark: 'error', title: 'A container keeps stopping', detail: { text: 'api-1 · shop' }, to: { page: 'pods' }, members: 3, tip: 'Container app keeps stopping.' },
  { id: 'finding:api', mark: 'attention', title: 'A rollout does not end', detail: { text: 'api · shop' }, to: { page: 'deployment', params: { namespace: 'shop', name: 'api' } } },
];
const SAID: readonly AttentionRow[] = [
  { id: 'jobs:unreadable', mark: 'attention', title: 'Jobs can\'t be listed', detail: { text: 'You don\'t have permission to list Jobs.' } },
  { id: 'api-groups', mark: 'attention', title: '2 API groups are unavailable', detail: { text: 'metrics.k8s.io/v1beta1 and 1 more', stale: { at: NOW - 4 * 60_000 } } },
];
const ATTENTION: readonly AttentionRow[] = [...FOUND, ...SAID];
const needs = (over: Partial<Attention> = {}): Attention => ({ found: FOUND, said: SAID, count: 4, retry: undefined, ...over });

const WORKLOADS: readonly WorkloadRow[] = [
  { id: 'pods', label: 'Pods', to: { page: 'pods' }, status: { role: 'error', label: 'Needs attention' }, total: { kind: 'text', text: '5,025' }, failing: { kind: 'link', text: '3', to: { page: 'pods' } } },
  { id: 'jobs', label: 'Jobs', to: { page: 'jobs' }, status: { role: 'progress', label: 'Loading' }, total: { kind: 'missing', name: 'Not loaded yet' }, failing: { kind: 'missing', name: 'Not loaded yet' } },
  { id: 'cronjobs', label: 'CronJobs', to: { page: 'cronjobs' }, status: { role: 'healthy', label: 'Healthy' }, total: { kind: 'text', text: '4' }, failing: { kind: 'text', text: 'None failing' } },
];

const CLUSTER: readonly ClusterRow[] = [
  { id: 'version', label: 'Kubernetes version', value: { kind: 'text', text: 'v1.31.4', tip: 'v1.31.4-eks-aeac579' } },
  { id: 'nodes', label: 'Nodes', value: { kind: 'link', text: '3 · 2 ready', to: { page: 'nodes' } } },
  { id: 'namespaces', label: 'Namespaces', value: { kind: 'loading' } },
  { id: 'api-server', label: 'API server', value: { kind: 'stale', text: 'https://10.0.0.1:6443', at: NOW - 4 * 60_000 }, mono: true, wide: true },
];

function model(over: Partial<OverviewModel> = {}): OverviewModel {
  return {
    state: { role: 'healthy', label: 'Connected' },
    facts: [{ text: 'EKS' }, { text: 'v1.31.4' }],
    attention: needs(),
    workloads: { rows: WORKLOADS, retry: undefined },
    cluster: CLUSTER,
    ...over,
  };
}

const overview = (view: DetailView) => {
  const tab = view.tabs.overview;
  if (tab?.kind !== 'overview') {
    throw new Error('the Overview tab is not an overview');
  }

  return tab;
};
const section = (view: DetailView, id: string): DetailSection => {
  const found = overview(view).sections.find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new Error(`no section ${id}`);
  }

  return found;
};
const listOf = (view: DetailView) => section(view, 'attention') as DetailListSection;
const tableOf = (view: DetailView) => section(view, 'workloads') as DetailTableSection<WorkloadRow>;
const kvOf = (view: DetailView) => section(view, 'cluster') as DetailKvSection;

describe('the page: the header and the sections', () => {
  it('says the chip and the facts the model says, has no command of its own (the page owns Refresh) and no operation or tab count', () => {
    const view = overviewView(model());

    expect(view.state).toEqual({ role: 'healthy', label: 'Connected' });
    expect(view.facts).toEqual([{ text: 'EKS' }, { text: 'v1.31.4' }]);
    expect(view.commands).toBeUndefined();
    expect(view.operation).toBeUndefined();
    expect(view.counts).toBeUndefined();
  });

  it('has the one tab the definition names, an overview of sections and no summary line', () => {
    const view = overviewView(model());

    expect(Object.keys(view.tabs)).toEqual(['overview']);
    expect(overview(view)).not.toHaveProperty('summary');
  });

  it('has Needs attention, Cluster and Workloads, in the main column, in that order: the short sections before the table', () => {
    const { sections } = overview(overviewView(model()));

    expect(sections.map((candidate) => [candidate.id, candidate.kind, candidate.title, candidate.placement])).toEqual([
      ['attention', 'list', 'Needs attention', 'main'],
      ['cluster', 'kv', 'Cluster', 'main'],
      ['workloads', 'table', 'Workloads', 'main'],
    ]);
    const priorities = sections.map((candidate) => candidate.priority ?? 50);
    expect(priorities).toEqual([...priorities].sort((a, b) => a - b));
  });

  it('leaves out a section the model has none of: a section with nothing to say is not drawn', () => {
    const { sections } = overview(overviewView(model({ workloads: undefined })));

    expect(sections.map((candidate) => candidate.id)).toEqual(['attention', 'cluster']);
  });

  it('places the cards of other plugins after its own sections when the page gives a placement, and places nothing without one', () => {
    const placement = { extensionScopeKey: 'kind-a', outlets: [{ point: 'cluster-overview', context: { kubernetesVersion: 'v1.31.4' } }] };
    const placed = overviewView(model(), placement);

    expect(placed.extensionScopeKey).toBe('kind-a');
    expect(overview(placed).outlets).toEqual(placement.outlets);
    expect(overview(placed).sections.map((candidate) => candidate.id)).toEqual(['attention', 'cluster', 'workloads']);
    const bare = overviewView(model());
    expect(bare).not.toHaveProperty('extensionScopeKey');
    expect(overview(bare)).not.toHaveProperty('outlets');
  });

  it('is made of cells the host admits: every cell of every section is one of the vocabulary', () => {
    const view = overviewView(model());
    const cells = [
      ...listOf(view).rows.flatMap((row) => [row.title, ...(row.meta === undefined ? [] : [row.meta])]),
      ...WORKLOADS.flatMap((row) => tableOf(view).columns.map((column) => column.cell(row))),
      ...kvOf(view).rows.map((row) => row.cell),
    ];
    expect(cells.length).toBeGreaterThan(0);
    for (const cell of cells) {
      expect(typeof admitCell(cell)).toBe('object');
    }
  });
});

describe('Needs attention', () => {
  it('counts in the heading what the model counts, and has no number when the model has none', () => {
    expect(listOf(overviewView(model())).count).toBe(4);
    expect(listOf(overviewView(model({ attention: needs({ count: undefined }) }))).count).toBeUndefined();
  });

  it('has a row for what was found and then for what stands beside it, keyed by each, the objects of a row that stands for several as its value', () => {
    const { rows } = listOf(overviewView(model()));

    expect(rows.map((row) => row.id)).toEqual(ATTENTION.map((row) => row.id));
    expect(rows[0]).toMatchObject({ meta: { kind: 'text', text: '3' }, tip: 'Container app keeps stopping.' });
    expect(rows[1]?.meta).toBeUndefined();
  });

  const rowsOf = (count: number): AttentionRow[] => Array.from({ length: count }, (_, at) => ({ ...(FOUND[0] as AttentionRow), id: `row-${String(at)}` }));
  const attentionOf = (found: readonly AttentionRow[], shown?: { readonly all: boolean; readonly toggle: () => void }, said: readonly AttentionRow[] = []) =>
    listOf(overviewView(model({ attention: needs({ found, said, count: undefined }) }), undefined, shown));

  // What stands below the section must not move while the answer comes: it is four rows of two lines, whatever it has to say.
  it.each([0, 1, 4, 9])('is four rows of two lines with %i rows to say', (count) => {
    const { rows } = attentionOf(rowsOf(count));

    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.id)).size).toBe(4);
    expect(rows.every((row) => typeof row.detail === 'string' && row.detail !== '')).toBe(true);
  });

  it('keeps the rows past the fourth behind Show all, and takes them back with Show fewer', () => {
    const toggle = vi.fn();
    const few = attentionOf(rowsOf(6), { all: false, toggle });
    expect(few.rows.map((row) => row.id)).toEqual(['row-0', 'row-1', 'row-2', 'row-3']);
    expect(few.action).toMatchObject({ label: 'Show all 6' });
    few.action?.onSelect();
    expect(toggle).toHaveBeenCalledTimes(1);

    const all = attentionOf(rowsOf(6), { all: true, toggle });
    expect(all.rows).toHaveLength(6);
    expect(all.action).toMatchObject({ label: 'Show fewer' });
    expect(attentionOf(rowsOf(4), { all: false, toggle }).action).toBeUndefined();
  });

  it('keeps what was not checked in sight beside many findings, and never only behind Show all', () => {
    const toggle = vi.fn();
    const forty = attentionOf(rowsOf(40), { all: false, toggle }, SAID);
    expect(forty.rows.map((row) => row.id)).toEqual(['row-0', 'row-1', 'jobs:unreadable', 'api-groups']);
    expect(forty.action).toMatchObject({ label: 'Show all 42' });

    // With more of them than places, one place is left for what was found.
    const gaps = ['a', 'b', 'c', 'd', 'e'].map((id): AttentionRow => ({ id, mark: 'unchecked', title: id }));
    expect(attentionOf(rowsOf(2), { all: false, toggle }, gaps).rows.map((row) => row.id)).toEqual(['row-0', 'a', 'b', 'c']);
  });

  it('leads each row with the glyph and word of its mark, and the row that goes somewhere is one link to it, drawn by the host around the title', () => {
    const { rows } = listOf(overviewView(model()));

    expect(rows.map((row) => row.lead)).toEqual([
      { kind: 'status', label: 'Error', role: 'error' },
      { kind: 'status', label: 'Attention', role: 'attention' },
      { kind: 'status', label: 'Attention', role: 'attention' },
      { kind: 'status', label: 'Attention', role: 'attention' },
    ]);
    expect(rows.map((row) => row.to)).toEqual([{ page: 'pods' }, { page: 'deployment', params: { namespace: 'shop', name: 'api' } }, undefined, undefined]);
  });

  it('says the detail under the title, and none for a row that has none', () => {
    const { rows } = attentionOf([{ ...(FOUND[0] as AttentionRow), detail: undefined }, FOUND[1] as AttentionRow]);

    expect(rows[0]?.detail).toBe('\u00a0');
    expect(rows[1]?.detail).toBe('api · shop');
  });

  it('says a stale fact is stale, and when it was read: the age of the read is the row\'s value, kept current by the host\'s one clock, and the instant is in the row\'s tip', () => {
    const { rows } = listOf(overviewView(model()));

    expect(rows[3]).toMatchObject({ detail: 'metrics.k8s.io/v1beta1 and 1 more', meta: { kind: 'age', at: NOW - 4 * 60_000 }, tip: 'Not current: last read 2026-11-25 11:56 UTC' });
    expect(rows[2]?.meta).toBeUndefined();
    expect(rows[2]?.tip).toBeUndefined();
  });

  it('says a stale fact whose time is not known is stale, with a dash that says so', () => {
    const stale = { ...(SAID[1] as AttentionRow), detail: { text: 'x', stale: { at: undefined } } };
    const { rows } = attentionOf([], undefined, [stale]);

    expect(rows[0]).toMatchObject({ meta: { kind: 'none' }, tip: 'Not current: last read at an unknown time' });
  });

  it('offers Retry in the heading when the model has one to offer, and asks it when it is chosen', () => {
    const retry = vi.fn();
    const withRetry = listOf(overviewView(model({ attention: needs({ retry }) })));

    expect(withRetry.action).toMatchObject({ label: 'Retry', icon: 'refresh' });
    withRetry.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry when the model has none: a button that does nothing is not drawn', () => {
    expect(listOf(overviewView(model())).action).toBeUndefined();
  });
});

describe('Workloads', () => {
  const cell = (id: string, row: WorkloadRow) => {
    const column = tableOf(overviewView(model())).columns.find((candidate) => candidate.id === id);
    if (column === undefined) {
      throw new Error(`no column ${id}`);
    }

    return column.cell(row);
  };
  const row = (id: string): WorkloadRow => WORKLOADS.find((candidate) => candidate.id === id) as WorkloadRow;

  it('has the columns of the mock\'s table: Kind, Status, Total and Failing, the numbers at the end', () => {
    const { columns } = tableOf(overviewView(model()));

    expect(columns.map((column) => [column.id, column.header, column.width, column.align])).toEqual([
      ['kind', 'Kind', undefined, undefined],
      ['status', 'Status', 157, undefined],
      ['total', 'Total', 96, 'end'],
      ['failing', 'Failing', 120, 'end'],
    ]);
  });

  it('has a row for each of the model\'s, keyed by its kind\'s page', () => {
    const table = tableOf(overviewView(model()));

    expect(table.rows).toBe(WORKLOADS);
    expect(table.rows.map(table.getRowKey)).toEqual(['pods', 'jobs', 'cronjobs']);
  });

  it('draws the kind as a link to its list', () => {
    expect(cell('kind', row('pods'))).toEqual({ kind: 'ref', text: 'Pods', to: { page: 'pods' } });
  });

  it('draws the status with the glyph of its role and its word: never a colour alone', () => {
    expect([cell('status', row('pods')), cell('status', row('jobs')), cell('status', row('cronjobs'))]).toEqual([
      { kind: 'status', label: 'Needs attention', role: 'error' },
      { kind: 'status', label: 'Loading', role: 'progress' },
      { kind: 'status', label: 'Healthy', role: 'healthy' },
    ]);
  });

  it('draws a number as text, a count of what fails as a link to the list, and a state in words', () => {
    expect(cell('total', row('pods'))).toEqual({ kind: 'text', text: '5,025' });
    expect(cell('failing', row('pods'))).toEqual({ kind: 'ref', text: '3', to: { page: 'pods' } });
    expect(cell('failing', row('cronjobs'))).toEqual({ kind: 'text', text: 'None failing' });
  });

  it('draws what is not loaded yet as a dash that says so, never as a zero', () => {
    expect(cell('total', row('jobs'))).toEqual({ kind: 'none', reason: 'Not loaded yet' });
  });

  it('offers Retry in the heading when the model has one, and asks it', () => {
    const retry = vi.fn();
    const table = tableOf(overviewView(model({ workloads: { rows: WORKLOADS, retry } })));

    expect(table.action).toMatchObject({ label: 'Retry', icon: 'refresh' });
    table.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(tableOf(overviewView(model())).action).toBeUndefined();
  });
});

describe('Cluster', () => {
  const cells = (rows: readonly ClusterRow[]) => kvOf(overviewView(model({ cluster: rows }))).rows.map((row) => row.cell);

  it('is two columns of facts, with a label track that holds `Kubernetes version`, the rows the model says', () => {
    const kv = kvOf(overviewView(model()));

    expect(kv.columns).toBe(2);
    expect(kv.rows.map((row) => [row.id, row.label])).toEqual([['version', 'Kubernetes version'], ['nodes', 'Nodes'], ['namespaces', 'Namespaces'], ['api-server', 'API server']]);
  });

  it('spans the whole row for the address, and no other row, and draws it in the code face', () => {
    const { rows } = kvOf(overviewView(model()));

    expect(rows.map((row) => [row.id, row.wide ?? false])).toEqual([['version', false], ['nodes', false], ['namespaces', false], ['api-server', true]]);
    expect(rows[0]?.cell).toEqual({ kind: 'text', text: 'v1.31.4', tip: 'v1.31.4-eks-aeac579' });
  });

  it('draws a count as a link to its list', () => {
    expect(cells(CLUSTER)[1]).toEqual({ kind: 'ref', text: '3 · 2 ready', to: { page: 'nodes' } });
  });

  it('keeps the link of a count that could not be refreshed, and says so in its tip', () => {
    const nodes: ClusterRow = { id: 'nodes', label: 'Nodes', value: { kind: 'link', text: '3 · 3 ready', to: { page: 'nodes' }, note: 'could not be refreshed' } };

    expect(cells([nodes])[0]).toEqual({ kind: 'ref', text: '3 · 3 ready', to: { page: 'nodes' }, tip: 'could not be refreshed' });
  });

  it('draws what is on its way as the loading state, in the progress role and its word', () => {
    expect(cells(CLUSTER)[2]).toEqual({ kind: 'status', label: 'Loading', role: 'progress' });
  });

  it('says a stale value is not current: an attention state with the instant it was last read in its tip', () => {
    expect(cells(CLUSTER)[3]).toEqual({ kind: 'status', label: 'https://10.0.0.1:6443', role: 'attention', tip: 'Last read 2026-11-25 11:56 UTC' });
  });

  it('says a stale value whose time is not known is stale, and says so', () => {
    expect(cells([{ id: 'version', label: 'Kubernetes version', value: { kind: 'stale', text: 'v1.35.0', at: undefined } }])[0]).toEqual({ kind: 'status', label: 'v1.35.0', role: 'attention', tip: 'Last read at an unknown time' });
  });

  it('says in words a fact that is not known: not a dash, and not a value', () => {
    expect(cells([{ id: 'version', label: 'Kubernetes version', value: { kind: 'words', text: 'Not reported by the server' } }])[0]).toEqual({ kind: 'text', text: 'Not reported by the server' });
  });
});
