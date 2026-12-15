import { LinkProvider, type LinkHandler, type LinkTarget } from '@omniviewdev/kit';
import type { DetailKvSection, DetailListSection, DetailTableSection, DetailTagsSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { conditionRows } from './conditions';
import { annotationModels, labelModels, MASK } from './metadata';
import { card, facts, momentFact, presentSections, refFact, runningFact, tagsFact, textFact, type KindOverview, type ObjectRef, type OverviewSection, type OverviewTable, type OverviewTableRow } from './overview';
import { detailView, type DetailViewInputs } from './view';

// The page of an object as the host draws it (the contribution contract's `DetailView`), from a kind's overview: the header's state, facts and commands, and the Overview tab's sections. The
// page decides how each is drawn, for every kind alike and from the kit's atoms.

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);

const OVERVIEW: KindOverview = {
  state: { word: 'Available', role: 'healthy' },
  createdAt: NOW - 6 * 86_400_000,
  details: facts(
    textFact('strategy', 'Strategy', 'Rolling update · max surge 25%, max unavailable 25%'),
    textFact('revision', 'Revision', '1'),
    tagsFact('selector', 'Selector', [{ key: 'app', value: 'cart-api' }], { wide: true }),
    refFact('owner', 'Owner', { kind: 'CronJob', name: 'nightly', namespace: 'batch' }),
    refFact('account', 'Service account', { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' }, { text: 'builder' }),
    momentFact('last', 'Last schedule', NOW - 3 * 60_000),
    runningFact('duration', 'Duration', NOW - 372_000),
    textFact('ip', 'Cluster IP', '10.96.0.1', { mono: true }),
  ),
  conditions: conditionRows([{ type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable', lastTransitionTime: '2026-11-19T20:10:00Z' }]),
  labels: labelModels({ app: 'cart-api', tier: 'web' }),
  annotations: annotationModels({ 'deployment.kubernetes.io/revision': '1', 'kubectl.kubernetes.io/last-applied-configuration': 'SECRET-APPLIED-VALUE', 'example.io/api-token': 'SECRET-TOKEN' }),
};

/** The kinds the plugin has a page for: a CronJob has one, a ServiceAccount has not. */
const resolve = ({ kind, name, namespace }: ObjectRef): LinkTarget | undefined => (kind === 'CronJob' ? { page: 'cronjob', params: { namespace: namespace ?? '', name } } : undefined);

const inputs = (over: Partial<DetailViewInputs> = {}): DetailViewInputs => ({ kind: 'Deployment', namespace: 'checkout', age: '6d', resolve, ...over });

const handler: LinkHandler = {
  hrefOf: ({ page, params }) => `#/kubernetes/${page}?${new URLSearchParams(params).toString()}`,
  onOpen: () => undefined,
};
const linked = (node: ReactNode) => <LinkProvider handler={handler}>{node}</LinkProvider>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const overviewTab = (view: DetailView) => {
  const tab = view.tabs.overview;
  if (tab?.kind !== 'overview') {
    throw new Error('the Overview tab is not an overview');
  }

  return tab;
};

describe('the header', () => {
  it('says the state in the platform\'s word with the glyph of its role', () => {
    expect(detailView(OVERVIEW, inputs()).state).toEqual({ role: 'healthy', label: 'Available' });
  });

  it('draws work that waits to start with the clock, and a word the table has no role for with the neutral one', () => {
    expect(detailView({ ...OVERVIEW, state: { word: 'Pending', role: 'progress' } }, inputs()).state).toEqual({ role: 'progress', label: 'Pending', queued: true });
    expect(detailView({ ...OVERVIEW, state: { word: 'Terminating', role: 'progress' } }, inputs()).state).toEqual({ role: 'progress', label: 'Terminating', queued: false });
    expect(detailView({ ...OVERVIEW, state: { word: 'FailureTarget', role: undefined } }, inputs()).state).toEqual({ role: 'info', label: 'FailureTarget' });
  });

  it('has no chip for an object that says no state, and none is made up', () => {
    expect(detailView({ ...OVERVIEW, state: undefined }, inputs()).state).toBeUndefined();
  });

  it('says what it is, where it is and how old it is: the mock\'s identity line (K59: at most three of Kind, Namespace and Age)', () => {
    expect(detailView(OVERVIEW, inputs()).facts).toEqual([{ text: 'Deployment' }, { text: 'checkout' }, { text: '6d' }]);
  });

  it('says no namespace for an object that lives in none, and no age for one that has no creation time', () => {
    expect(detailView(OVERVIEW, inputs({ kind: 'Node', namespace: undefined })).facts).toEqual([{ text: 'Node' }, { text: '6d' }]);
    expect(detailView(OVERVIEW, inputs({ age: '' })).facts).toEqual([{ text: 'Deployment' }, { text: 'checkout' }]);
  });

  it('has only the Overview tab, and no count, when the page gives no Containers tab', () => {
    const view = detailView(OVERVIEW, inputs());
    expect(Object.keys(view.tabs)).toEqual(['overview']);
    expect(view.counts).toBeUndefined();
  });

  it('has the Containers tab as the plugin\'s own content, after the Overview, with the number of containers on it', () => {
    const content = <span>containers</span>;
    const view = detailView(OVERVIEW, inputs({ containers: { content, count: 4 } }));
    expect(Object.keys(view.tabs)).toEqual(['overview', 'containers']);
    expect(view.tabs.containers).toEqual({ kind: 'custom', content });
    expect(view.counts).toEqual({ containers: 4 });
  });

  it('says no count for a template that holds no list of containers, which a zero would say wrongly', () => {
    const view = detailView(OVERVIEW, inputs({ containers: { content: <span>containers</span>, count: undefined } }));
    expect(Object.keys(view.tabs)).toEqual(['overview', 'containers']);
    expect(view.counts).toBeUndefined();
  });
});

describe('the Overview', () => {
  it('has sections only: the page draws no summary line', () => {
    expect(overviewTab(detailView(OVERVIEW, inputs()))).not.toHaveProperty('summary');
  });

  it('has the Details, the Conditions, the Labels and the Annotations: the Details first in the main column, the Conditions after the kind\'s own sections, the labels and annotations in the aside', () => {
    const { sections } = overviewTab(detailView(OVERVIEW, inputs()));
    expect(sections.map(({ id, kind, priority, placement }) => [id, kind, priority, placement])).toEqual([
      ['details', 'kv', 10, undefined],
      ['conditions', 'table', 90, undefined],
      ['labels', 'tags', 30, 'aside'],
      ['annotations', 'tags', 40, 'aside'],
    ]);
  });

  it('does not draw a section that has nothing to say', () => {
    const empty: KindOverview = { ...OVERVIEW, details: [], conditions: [], labels: [], annotations: [] };
    expect(overviewTab(detailView(empty, inputs())).sections).toEqual([]);
  });

  it('has the Details in two columns, with a name and a value for each row of the kind', () => {
    const details = overviewTab(detailView(OVERVIEW, inputs())).sections.find((section): section is DetailKvSection => section.id === 'details');
    expect(details?.columns).toBe(2);
    expect(details?.rows.map((row) => [row.id, row.label, row.wide === true, row.mono === true])).toEqual([
      ['strategy', 'Strategy', false, false],
      ['revision', 'Revision', false, false],
      ['selector', 'Selector', true, false],
      ['owner', 'Owner', false, false],
      ['account', 'Service account', false, false],
      ['last', 'Last schedule', false, false],
      ['duration', 'Duration', false, false],
      ['ip', 'Cluster IP', false, true],
    ]);
  });

  it('has the Conditions as the Pod page has them: the condition with its role, the status, the reason and the time of the last change', () => {
    const conditions = overviewTab(detailView(OVERVIEW, inputs())).sections.find((section): section is DetailTableSection<(typeof OVERVIEW.conditions)[number]> => section.id === 'conditions');
    expect(conditions?.columns.map((column) => column.header)).toEqual(['Condition', 'Status', 'Reason', 'Last change']);
    expect(conditions?.rows.map((row) => conditions.getRowKey(row))).toEqual(['Available:0']);
  });

  it('has the labels, ten shown and the rest behind "Show all", and the annotations, six', () => {
    const { sections } = overviewTab(detailView(OVERVIEW, inputs()));
    const labels = sections.find((section): section is DetailTagsSection => section.id === 'labels');
    const annotations = sections.find((section): section is DetailTagsSection => section.id === 'annotations');
    expect(labels).toMatchObject({ count: 2, visible: 10, items: [{ key: 'app', value: 'cart-api' }, { key: 'tier', value: 'web' }] });
    expect(annotations).toMatchObject({ count: 3, visible: 6 });
  });

  it('keeps the value of every annotation that can hold a credential out of the page: the key shows with the mask, and the value is nowhere in what the page says', () => {
    const view = detailView(OVERVIEW, inputs());
    const annotations = overviewTab(view).sections.find((section): section is DetailTagsSection => section.id === 'annotations');
    expect(annotations?.items).toEqual([
      { key: 'deployment.kubernetes.io/revision', value: '1' },
      { key: 'example.io/api-token', value: MASK },
      { key: 'kubectl.kubernetes.io/last-applied-configuration', value: MASK },
    ]);
    expect(JSON.stringify(view)).not.toContain('SECRET-APPLIED-VALUE');
    expect(JSON.stringify(view)).not.toContain('SECRET-TOKEN');
  });
});

describe('the value of a row of the Details card', () => {
  const rowValue = (id: string): ReactNode => {
    const details = overviewTab(detailView(OVERVIEW, inputs())).sections.find((section): section is DetailKvSection => section.id === 'details');
    return details?.rows.find((row) => row.id === id)?.value;
  };

  it('is text, whole', () => {
    render(linked(<span data-testid="value">{rowValue('strategy')}</span>));
    expect(screen.getByTestId('value')).toHaveTextContent('Rolling update · max surge 25%, max unavailable 25%');
  });

  it('is chips for a selector, named by the row', () => {
    render(linked(<span>{rowValue('selector')}</span>));
    expect(screen.getByRole('group', { name: 'Selector' })).toHaveTextContent('app');
    expect(screen.getByRole('group', { name: 'Selector' })).toHaveTextContent('cart-api');
  });

  it('is a link to the page of the object when the plugin has a page for its kind: a real anchor with the object\'s identity', () => {
    render(linked(<span>{rowValue('owner')}</span>));
    const link = screen.getByRole('link', { name: 'CronJob nightly' });
    expect(link).toHaveAttribute('href', '#/kubernetes/cronjob?namespace=batch&name=nightly');
  });

  it('is plain text for an object of a kind the plugin has no page for: no link goes nowhere', () => {
    render(linked(<span data-testid="value">{rowValue('account')}</span>));
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByTestId('value')).toHaveTextContent('builder');
  });

  it('is the time since an instant, with the instant in the tip, and the time since a start that has not ended', () => {
    render(linked(<span data-testid="value">{rowValue('last')}</span>));
    expect(screen.getByTestId('value')).toHaveTextContent('3m');
    expect(screen.getByTestId('value').querySelector('[data-ov-tip]')).toHaveAttribute('data-ov-tip', '2026-11-21 11:57 UTC');
    cleanup();
    render(linked(<span data-testid="value">{rowValue('duration')}</span>));
    expect(screen.getByTestId('value')).toHaveTextContent('6 min 12 s');
  });
});

describe('the dialog a command of the kind asks in', () => {
  it('is held by the first row of the Details card, once, and by no other', () => {
    const details = overviewTab(detailView(OVERVIEW, inputs({ dialog: <aside data-testid="asking">Asks</aside> }))).sections.find((section): section is DetailKvSection => section.id === 'details');
    const { container } = render(linked(<>{details?.rows.map((row) => <div key={row.id}>{row.value}</div>)}</>));
    expect(screen.getAllByTestId('asking')).toHaveLength(1);
    expect(container.children[0]).toContainElement(screen.getByTestId('asking'));
  });
});

describe('the sections a kind adds beside the Details', () => {
  const onSelect = vi.fn();
  const withSections = (...sections: NonNullable<KindOverview['sections']>): DetailView => detailView({ ...OVERVIEW, sections }, inputs());
  const added = (view: DetailView, id: string) => overviewTab(view).sections.find((section) => section.id === id);

  it('draws a matrix as a small table in the main column: the row\'s words, a narrow column for each column given, and the words for what no column takes only when a row has some', () => {
    const rows = [
      { id: 'pods', label: 'pods', marks: { get: { kind: 'all' as const }, list: { kind: 'some' as const, tip: 'list pods: only a' } }, other: 'deletecollection' },
      { id: 'nodes', label: 'nodes', marks: {} },
    ];
    const matrix = withSections({ kind: 'matrix', id: 'rules', title: 'Rules', rowHeader: 'Resource', columns: ['get', 'list'], otherLabel: 'Other verbs', rows, priority: 20 });
    const table = added(matrix, 'rules') as DetailTableSection<(typeof rows)[number]>;
    expect(table).toMatchObject({ kind: 'table', title: 'Rules', count: 2, priority: 20 });
    expect(table.columns.map((column) => column.header)).toEqual(['Resource', 'get', 'list', 'Other verbs']);
    const { container } = render(linked(<>{table.columns[1]?.cell?.(rows[0]!)}{table.columns[2]?.cell?.(rows[0]!)}{table.columns[1]?.cell?.(rows[1]!)}</>));
    expect([...container.querySelectorAll('[data-ov-tip]')].map((node) => node.getAttribute('data-ov-tip'))).toEqual(['get granted', 'list pods: only a']);
    const noOther = added(withSections({ kind: 'matrix', id: 'rules', title: 'Rules', rowHeader: 'Resource', columns: ['get'], otherLabel: 'Other verbs', rows: [rows[1]!] }), 'rules') as DetailTableSection<unknown>;
    expect(noOther.columns.map((column) => column.header)).toEqual(['Resource', 'get']);
  });

  it('counts the rows of a list unless it says otherwise, counts none when it says null, and gives a section its command', () => {
    const rows = [{ id: 'a', title: { kind: 'text' as const, text: 'a' } }, { id: 'b', title: { kind: 'text' as const, text: 'b' } }];
    const action = { label: 'View all 9', onSelect };
    const view = withSections(
      { kind: 'list', id: 'plain', title: 'Plain', rows },
      { kind: 'list', id: 'counted', title: 'Counted', rows, count: 9, action },
      { kind: 'list', id: 'open', title: 'Open', rows, count: null },
      { kind: 'card', id: 'card', title: 'Card', rows: [{ id: 'r', label: 'State', value: { kind: 'text', text: 'x' } }], action: { label: 'Retry', onSelect } },
    );
    expect(added(view, 'plain')).toMatchObject({ count: 2 });
    expect(added(view, 'counted')).toMatchObject({ count: 9, action });
    expect(added(view, 'open')?.count).toBeUndefined();
    expect(added(view, 'card')?.action?.label).toBe('Retry');
    added(view, 'counted')?.action?.onSelect();
    expect(onSelect).toHaveBeenCalledOnce();
  });
});

describe('the sections a kind adds', () => {
  const withSections = (sections: readonly OverviewSection[]) => overviewTab(detailView({ ...OVERVIEW, sections }, inputs())).sections;
  const TABLE: OverviewTable = {
    kind: 'table',
    id: 'quota',
    title: 'Quota compute',
    priority: 17,
    columns: [{ id: 'resource', header: 'Resource' }, { id: 'usage', header: 'Used' }, { id: 'max', header: 'Max', width: 88, align: 'end' }],
    rows: [
      { id: 'pods', cells: { resource: { kind: 'text', text: 'pods' }, usage: { kind: 'meter', label: 'pods', ratio: 0.4, valueText: '4 of 10 \u00b7 40%' }, max: { kind: 'text', text: '10' } } },
      { id: 'jobs', cells: { resource: { kind: 'text', text: 'count/jobs' } } },
    ],
  };

  it('has a list with its count by default, with none when the kind says none, with the count it says, and with the one command it gives', () => {
    const onSelect = vi.fn();
    const rows = [{ id: 'a', title: { kind: 'text', text: 'A' } }, { id: 'b', title: { kind: 'text', text: 'B' } }] as const;
    const lists = withSections([
      { kind: 'list', id: 'by-default', title: 'Rows', rows },
      { kind: 'list', id: 'none', title: 'None', rows, count: null, action: { label: 'Retry', onSelect } },
      { kind: 'list', id: 'said', title: 'Said', rows, count: 0 },
    ]).filter((section): section is DetailListSection => section.kind === 'list');
    expect(lists.map((list) => [list.id, list.count, list.action?.label])).toEqual([['by-default', 2, undefined], ['none', undefined, 'Retry'], ['said', 0, undefined]]);
    lists[1]?.action?.onSelect();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('draws a state in a list as the platform\'s word with the glyph of its role', () => {
    const [list] = withSections([{ kind: 'list', id: 'a', title: 'Needs attention', rows: [{ id: 'x', title: { kind: 'text', text: 'Deployment api' }, meta: { kind: 'status', word: 'Failing', role: 'error' } }] }]).filter((section): section is DetailListSection => section.kind === 'list');
    render(linked(<span data-testid="meta">{list?.rows[0]?.meta}</span>));
    expect(screen.getByTestId('meta')).toHaveTextContent('Failing');
  });

  it('has a table in the main column, counted, with the first column naming the row, a column of its own width at its end and the rest sharing what is left', () => {
    const table = withSections([TABLE]).find((section): section is DetailTableSection<OverviewTableRow> => section.id === 'quota');
    expect(table).toMatchObject({ kind: 'table', title: 'Quota compute', count: 2, priority: 17, placement: 'main' });
    expect(table?.columns.map((column) => [column.id, column.header, column.fit, column.width, column.align])).toEqual([
      ['resource', 'Resource', 'id', undefined, undefined],
      ['usage', 'Used', 'flex', undefined, undefined],
      ['max', 'Max', 'fixed', 88, 'end'],
    ]);
    expect(table?.rows.map((row) => table.getRowKey(row))).toEqual(['pods', 'jobs']);
  });

  it('keeps the columns of a table it is given again, so that a page that is drawn again does not make the table\'s columns new', () => {
    const first = withSections([TABLE]).find((section): section is DetailTableSection<OverviewTableRow> => section.id === 'quota');
    const again = withSections([TABLE]).find((section): section is DetailTableSection<OverviewTableRow> => section.id === 'quota');
    expect(again?.columns).toBe(first?.columns);
  });

  it('draws a quantity as the kit\'s meter named for what it measures with its figures beside it, text as a run, and a dash that says what is missing', () => {
    const table = withSections([TABLE]).find((section): section is DetailTableSection<OverviewTableRow> => section.id === 'quota');
    const [first, second] = table?.rows ?? [];
    const cells = (row: OverviewTableRow | undefined) => table?.columns.map((column) => (row === undefined ? null : column.cell(row)));
    render(linked(<div data-testid="first">{cells(first)}</div>));
    expect(screen.getByTestId('first')).toHaveTextContent('pods');
    expect(screen.getByRole('img', { name: /pods.*4 of 10/ })).toBeInTheDocument();
    cleanup();
    render(linked(<div data-testid="second">{cells(second)}</div>));
    expect(screen.getByRole('img', { name: 'No used' })).toBeInTheDocument();
  });

  it('has a card in as many columns as it says, and the label track it says', () => {
    const [card] = withSections([{ kind: 'card', id: 'contents', title: 'Contents', columns: 3, labelWidth: 160, rows: [{ id: 'pods', label: 'Pods', value: { kind: 'text', text: '5' } }] }]).filter((section): section is DetailKvSection => section.id === 'contents');
    expect(card).toMatchObject({ kind: 'kv', columns: 3, labelWidth: 160 });
  });
});

describe('a card the kind adds, with a state, a control and a surface of its own', () => {
  const opened = vi.fn();
  const added = card('certificate', 'Certificate', [textFact('to', 'Issued to', 'web.example.com'), { id: 'status', label: 'Status', value: { kind: 'status', word: 'Expires soon', role: 'attention', tip: 'Expires in 12 days' } }], {
    action: { label: 'View certificate', icon: 'shield-check', onSelect: opened },
    layer: <aside data-testid="viewer">Viewer</aside>,
  });
  const section = () => overviewTab(detailView({ ...OVERVIEW, sections: presentSections(added) }, inputs())).sections.find((candidate): candidate is DetailKvSection => candidate.id === 'certificate');

  it('has the control in its heading, as the page draws a list\'s', () => {
    expect(section()?.action).toEqual({ label: 'View certificate', icon: 'shield-check', onSelect: opened });
  });

  it('draws a state as the glyph of its role beside the platform\'s word, and says what the word alone does not in its tip', () => {
    const { container } = render(linked(<>{section()?.rows.map((row) => <div key={row.id}>{row.value}</div>)}</>));
    expect(screen.getByText('Expires soon')).toBeInTheDocument();
    expect(container.querySelector('[data-ov-tip="Expires in 12 days"]')).not.toBeNull();
  });

  it('holds the surface it opens in its first row, once, and in no other', () => {
    const { container } = render(linked(<>{section()?.rows.map((row) => <div key={row.id}>{row.value}</div>)}</>));
    expect(screen.getAllByTestId('viewer')).toHaveLength(1);
    expect(container.children[0]).toContainElement(screen.getByTestId('viewer'));
  });

  it('has no control and no surface when the kind states none: nothing is made up', () => {
    const plain = card('certificate', 'Certificate', [textFact('to', 'Issued to', 'web.example.com')]);
    const drawn = overviewTab(detailView({ ...OVERVIEW, sections: presentSections(plain) }, inputs())).sections.find((candidate): candidate is DetailKvSection => candidate.id === 'certificate');
    expect(drawn?.action).toBeUndefined();
  });
});
