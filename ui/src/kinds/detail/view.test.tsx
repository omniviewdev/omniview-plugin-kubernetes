import type { LinkTarget } from '@omniviewdev/kit';
import type { DetailKvSection, DetailTableSection, DetailTagsSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import { admitCell } from '@omniviewdev/runtime/ui/testing';
import { describe, expect, it, vi } from 'vitest';

import { conditionRows } from './conditions';
import { annotationModels, labelModels, MASK } from './metadata';
import { card, facts, listOf, momentFact, presentSections, refFact, runningFact, tagsFact, textFact, type KindOverview, type ObjectRef } from './overview';
import { detailView, type DetailViewInputs } from './view';

// The page of an object as the host draws it (the contribution contract's `DetailView`), from a kind's overview: the header's state, facts and commands, and the Overview tab's sections. The
// rows of the sections are cells, which the host checks and draws: these tests say which cell each row has, and that the host admits every one.

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);

/** The kinds the plugin has a page for: a CronJob has one, a ServiceAccount has not. */
const resolve = ({ kind, name, namespace }: ObjectRef): LinkTarget | undefined => (kind === 'CronJob' ? { page: 'cronjob', params: { namespace: namespace ?? '', name } } : undefined);

const OVERVIEW: KindOverview = {
  state: { word: 'Available', role: 'healthy' },
  createdAt: NOW - 6 * 86_400_000,
  details: facts(
    textFact('strategy', 'Strategy', 'Rolling update · max surge 25%, max unavailable 25%'),
    textFact('revision', 'Revision', '1'),
    tagsFact('selector', 'Selector', [{ key: 'app', value: 'cart-api' }], { wide: true }),
    refFact('owner', 'Owner', { kind: 'CronJob', name: 'nightly', namespace: 'batch' }, { resolve }),
    refFact('account', 'Service account', { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' }, { text: 'builder', resolve }),
    momentFact('last', 'Last schedule', NOW - 3 * 60_000),
    runningFact('duration', 'Duration', NOW - 372_000),
    textFact('ip', 'Cluster IP', '10.96.0.1', { mono: true }),
  ),
  conditions: conditionRows([{ type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable', message: 'Deployment has minimum availability.', lastTransitionTime: '2026-11-19T20:10:00Z' }]),
  labels: labelModels({ app: 'cart-api', tier: 'web' }),
  annotations: annotationModels({ 'deployment.kubernetes.io/revision': '1', 'kubectl.kubernetes.io/last-applied-configuration': 'SECRET-APPLIED-VALUE', 'example.io/api-token': 'SECRET-TOKEN' }),
};

const inputs = (over: Partial<DetailViewInputs> = {}): DetailViewInputs => ({ kind: 'Deployment', namespace: 'checkout', age: '6d', resolve, ...over });

const overviewTab = (view: DetailView) => {
  const tab = view.tabs.overview;
  if (tab?.kind !== 'overview') {
    throw new Error('the Overview tab is not an overview');
  }

  return tab;
};
const detailsOf = (view: DetailView): DetailKvSection => {
  const found = overviewTab(view).sections.find((section): section is DetailKvSection => section.id === 'details');
  if (found === undefined) {
    throw new Error('no Details');
  }

  return found;
};
const cellOf = (id: string) => detailsOf(detailView(OVERVIEW, inputs())).rows.find((row) => row.id === id)?.cell;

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

  it('has the Details in two columns, with a name and a cell for each row of the kind', () => {
    const details = detailsOf(detailView(OVERVIEW, inputs()));
    expect(details.columns).toBe(2);
    expect(details.rows.map((row) => [row.id, row.label, row.wide === true, row.cell.kind])).toEqual([
      ['strategy', 'Strategy', false, 'text'],
      ['revision', 'Revision', false, 'text'],
      ['selector', 'Selector', true, 'tags'],
      ['owner', 'Owner', false, 'ref'],
      ['account', 'Service account', false, 'ref'],
      ['last', 'Last schedule', false, 'age'],
      ['duration', 'Duration', false, 'elapsed'],
      ['ip', 'Cluster IP', false, 'text'],
    ]);
  });

  it('has the Conditions as the Pod page has them: the condition with its role, the status, the reason and the time of the last change, each a cell', () => {
    const conditions = overviewTab(detailView(OVERVIEW, inputs())).sections.find((section): section is DetailTableSection<(typeof OVERVIEW.conditions)[number]> => section.id === 'conditions');
    expect(conditions?.columns.map((column) => column.header)).toEqual(['Condition', 'Status', 'Reason', 'Last change']);
    expect(conditions?.rows.map((row) => conditions.getRowKey(row))).toEqual(['Available:0']);
    const [row] = conditions?.rows ?? [];
    expect(conditions?.columns.map((column) => (row === undefined ? undefined : column.cell(row)))).toEqual([
      { kind: 'status', label: 'Available', role: 'healthy', tip: 'Deployment has minimum availability.' },
      { kind: 'text', text: 'True' },
      { kind: 'text', text: 'MinimumReplicasAvailable', tip: 'Deployment has minimum availability.' },
      { kind: 'age', at: Date.parse('2026-11-19T20:10:00Z') },
    ]);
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

  it('is made of cells the host admits: every cell of the Details and of the Conditions is one of the vocabulary', () => {
    const view = detailView(OVERVIEW, inputs());
    const cells = [
      ...detailsOf(view).rows.map((row) => row.cell),
      ...overviewTab(view).sections.flatMap((section) => (section.kind === 'table' ? section.rows.flatMap((row: never) => section.columns.map((column: { readonly cell: (row: never) => unknown }) => column.cell(row))) : [])),
    ];
    expect(cells.length).toBeGreaterThan(8);
    for (const cell of cells) {
      expect(typeof admitCell(cell)).toBe('object');
    }
  });
});

describe('the cell of a row of the Details card', () => {
  it('is text, whole, and in the code face for an address', () => {
    expect(cellOf('strategy')).toEqual({ kind: 'text', text: 'Rolling update · max surge 25%, max unavailable 25%' });
    expect(cellOf('ip')).toEqual({ kind: 'text', text: '10.96.0.1', mono: true });
  });

  it('is chips for a selector', () => {
    expect(cellOf('selector')).toEqual({ kind: 'tags', items: [{ text: 'app', value: 'cart-api' }] });
  });

  it('is a link to the page of the object when the plugin has a page for its kind, and plain text for an object of a kind it has none for: no link goes nowhere', () => {
    expect(cellOf('owner')).toEqual({ kind: 'ref', text: 'CronJob nightly', to: { page: 'cronjob', params: { namespace: 'batch', name: 'nightly' } } });
    expect(cellOf('account')).toEqual({ kind: 'ref', text: 'builder' });
  });

  it('is the time since an instant, which the host keeps current, and the time since a start that has not ended', () => {
    expect(cellOf('last')).toEqual({ kind: 'age', at: NOW - 3 * 60_000 });
    expect(cellOf('duration')).toEqual({ kind: 'elapsed', since: NOW - 372_000 });
  });
});

describe('the layer of the page', () => {
  it('holds the dialog a command of the kind asks in, once for the page, and no row holds it', () => {
    const dialog = <aside>Asks</aside>;
    const view = detailView(OVERVIEW, inputs({ layer: dialog }));
    expect(view.layer).toBe(dialog);
    expect(JSON.stringify(detailsOf(view).rows)).not.toContain('Asks');
  });

  it('is not there when the kind asks nothing: nothing is made up', () => {
    expect(detailView(OVERVIEW, inputs())).not.toHaveProperty('layer');
  });
});

describe('the sections a kind adds beside the Details', () => {
  const onSelect = vi.fn();
  const withSections = (...sections: NonNullable<KindOverview['sections']>): DetailView => detailView({ ...OVERVIEW, sections }, inputs());
  const added = (view: DetailView, id: string) => overviewTab(view).sections.find((section) => section.id === id);

  it('hands the contract\'s own sections to the host as they are, between the Details and the Conditions', () => {
    const rows = [{ id: 'a', title: { kind: 'text' as const, text: 'a' } }];
    const list = listOf('plain', 'Plain', rows);
    const view = withSections(...presentSections(list, card('card', 'Card', [textFact('r', 'State', 'x')], { action: { label: 'Retry', onSelect } })));
    expect(overviewTab(view).sections.map((section) => section.id)).toEqual(['details', 'plain', 'card', 'conditions', 'labels', 'annotations']);
    expect(added(view, 'plain')).toBe(list);
    expect(added(view, 'card')?.action?.label).toBe('Retry');
    added(view, 'card')?.action?.onSelect();
    expect(onSelect).toHaveBeenCalledOnce();
  });
});
