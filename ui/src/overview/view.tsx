import type { Cell, StatusCell } from '@omniviewdev/kit';
import type { DetailKvRow, DetailKvSection, DetailListRow, DetailListSection, DetailSection, DetailTableColumn, DetailTableSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';

import type { ClusterPlacement } from '../extensions/connection';
import { utcStamp } from '../kinds/detail/text';
import { none } from '../kinds/display';

import type { Attention, AttentionRow, ClusterRow, Figure, OverviewModel, Value, WorkloadRow, Workloads } from './model';
import type { WarningRow, Warnings } from './warnings';

// The overview as the host draws it (the contribution contract's `DetailView`), from the overview as data (`model.ts`): the header's chip and facts, the Overview tab's sections, all in the
// main column: the short ones first, so that they share a row (Needs attention, Cluster), then the Workloads table across the width, the Pods by state and the recent warnings. What the page says is the model's; the rows are cells of the vocabulary
// `omniview.cell/v1`, which the host checks and draws. The header has no command of its own (the page owns Refresh), and no operation.

// --- Needs attention ----------------------------------------------------------------------------------------------------------------------------------------------------

/** What comes before a row's title: the severity, as the glyph of its role beside its word (the kit's error and warning glyphs). */
const leadCell = ({ severity }: AttentionRow): StatusCell => (severity === 'error' ? { kind: 'status', label: 'Error', role: 'error' } : { kind: 'status', label: 'Attention', role: 'attention' });

/** The section is this many rows of two lines, whatever it has to say, so that nothing below it moves while the reads answer and rows come and go. */
const PLACES = 4;
/** An empty line: a row without a detail is one line high. */
const BLANK = '\u00a0';

/**
 * A fact that is not current says so: the age of its last read is the row's trailing value, kept current by the host's one age clock, and the instant is in the row's tip. What the model says of the objects stays the line under the title.
 */
const listRow = (row: AttentionRow): DetailListRow => {
  const { id, detail, to } = row;
  const stale = detail?.stale;
  const read = stale?.at;
  return {
    id,
    lead: leadCell(row),
    title: { kind: 'text', text: row.title },
    detail: detail === undefined || detail.text === '' ? BLANK : detail.text,
    ...(stale === undefined ? {} : { meta: read === undefined ? none('Read at an unknown time') : ({ kind: 'age', at: read } satisfies Cell) }),
    ...(stale === undefined ? {} : { tip: read === undefined ? 'Not current: last read at an unknown time' : `Not current: last read ${utcStamp(read) ?? ''}` }),
    ...(to === undefined ? {} : { to }),
  };
};

/** The one row of a section with nothing to list. */
const QUIET_ROWS: Readonly<Record<NonNullable<Attention['quiet']>, DetailListRow>> = {
  none: { id: 'quiet', lead: { kind: 'status', label: 'Healthy', role: 'healthy' }, title: { kind: 'text', text: 'Nothing needs attention' }, detail: 'Everything that was read is as it should be.' },
  reading: { id: 'quiet', lead: { kind: 'status', label: 'Reading', role: 'progress' }, title: { kind: 'text', text: 'Looking for problems' }, detail: 'The cluster is still being read.' },
  'so-far': { id: 'quiet', lead: { kind: 'status', label: 'Reading', role: 'progress' }, title: { kind: 'text', text: 'Nothing needs attention so far' }, detail: 'Part of the cluster is not read yet.' },
};

/** Whether the person asked for the rows past the places, and how they ask. */
export type AttentionShown = { readonly all: boolean; readonly toggle: () => void };

function attentionSection({ rows, count, retry, quiet }: Attention, { all, toggle }: AttentionShown): DetailListSection {
  const said = quiet === undefined ? rows.map(listRow) : [QUIET_ROWS[quiet]];
  const more = said.length > PLACES;
  // One action fits the heading. A read that failed is asked again by the page's Refresh too.
  const action = more
    ? { label: all ? 'Show fewer' : `Show all ${said.length.toLocaleString('en-US')}`, onSelect: toggle }
    : retry === undefined ? undefined : { label: 'Retry', icon: 'refresh' as const, onSelect: retry };
  const blank = Array.from({ length: Math.max(0, PLACES - said.length) }, (_, at): DetailListRow => ({ id: `blank-${String(at)}`, title: { kind: 'text', text: BLANK }, detail: BLANK }));
  return {
    id: 'attention',
    kind: 'list',
    title: 'Needs attention',
    placement: 'main',
    priority: 10,
    ...(count === undefined ? {} : { count }),
    ...(action === undefined ? {} : { action }),
    rows: more && !all ? said.slice(0, PLACES) : [...said, ...blank],
  };
}

// --- Workloads ----------------------------------------------------------------------------------------------------------------------------------------------------------

/** A number or a state in a cell: text, a link (a count of what fails), or the dash that says what is missing. */
function figureCell(figure: Figure): Cell {
  switch (figure.kind) {
    case 'text':
      return { kind: 'text', text: figure.text };
    case 'link':
      return { kind: 'ref', text: figure.text, to: figure.to };
    case 'missing':
      return none(figure.name);
  }
}

// The widths are the mock's worksheet (7.2 px a character plus the cell's padding): the longest status here is `Needs attention` with its glyph, the longest figure `None failing`.
const COLUMNS: ReadonlyArray<DetailTableColumn<WorkloadRow>> = [
  { id: 'kind', header: 'Kind', cell: (row) => ({ kind: 'ref', text: row.label, to: row.to }) },
  { id: 'status', header: 'Status', width: 157, cell: (row) => ({ kind: 'status', label: row.status.label, role: row.status.role }) },
  { id: 'total', header: 'Total', width: 96, align: 'end', cell: (row) => figureCell(row.total) },
  { id: 'failing', header: 'Failing', width: 120, align: 'end', cell: (row) => figureCell(row.failing) },
];

function workloadsSection({ rows, retry }: Workloads): DetailTableSection<WorkloadRow> {
  return {
    id: 'workloads',
    kind: 'table',
    title: 'Workloads',
    placement: 'main',
    priority: 20,
    ...(retry === undefined ? {} : { action: { label: 'Retry', icon: 'refresh' as const, onSelect: retry } }),
    columns: COLUMNS,
    rows,
    getRowKey: (row) => row.id,
  };
}

// --- Cluster ------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The value of a row of the Cluster section. A fact that is not current is an `attention` state with the instant it was last read in its tip; one that is not known says why in the person's words; a count that could not be refreshed keeps
 * its link and says so in the tip.
 */
function valueCell(value: Value, mono: true | undefined): Cell {
  switch (value.kind) {
    case 'text':
      return { kind: 'text', text: value.text, ...(mono === true ? { mono } : {}), ...(value.tip === undefined ? {} : { tip: value.tip }) };
    case 'link':
      return { kind: 'ref', text: value.text, to: value.to, ...(value.note === undefined ? {} : { tip: value.note }) };
    case 'stale': {
      const read = value.at === undefined ? 'Last read at an unknown time' : `Last read ${utcStamp(value.at) ?? ''}`;
      return { kind: 'status', label: value.text, role: 'attention', tip: value.tip === undefined ? read : `${value.tip} \u00b7 ${read}` };
    }

    case 'loading':
      return { kind: 'status', label: 'Loading', role: 'progress' };
    case 'words':
      return { kind: 'text', text: value.text };
    case 'ratio':
      // The tone is the value's own: it is at or above the threshold it came from.
      return { kind: 'ratio', value: value.value, label: value.label, text: value.text, ...(value.tone === undefined ? {} : { thresholds: [{ at: 0, tone: value.tone }] }) };
  }
}

const kvRow = ({ id, label, value, mono, wide }: ClusterRow): DetailKvRow => ({ id, label, cell: valueCell(value, mono), ...(wide === true ? { wide } : {}) });

function clusterSection(rows: readonly ClusterRow[]): DetailKvSection {
  // Two columns as the mock's `H.kv(rows, { columns: 2 })`, and a label track that holds `Kubernetes version` and no more: a usage bar and its words (`853 MiB of 31.3 GiB`) stand beside it in a narrow window.
  return { id: 'cluster', kind: 'kv', title: 'Cluster', placement: 'main', priority: 15, columns: 2, labelWidth: 130, rows: rows.map(kvRow) };
}

// --- Pods by state and recent warnings ------------------------------------------------------------------------------------------------------------------------------------

function podStatesSection(rows: readonly ClusterRow[]): DetailKvSection {
  return { id: 'pod-states', kind: 'kv', title: 'Pods by state', placement: 'main', priority: 25, columns: 2, labelWidth: 160, rows: rows.map(kvRow) };
}

const warningRow = ({ id, title, detail, at, to }: WarningRow): DetailListRow => ({
  id,
  lead: { kind: 'status', label: 'Warning', role: 'attention' },
  title: { kind: 'text', text: title },
  detail,
  meta: { kind: 'age', at },
  tip: detail,
  ...(to === undefined ? {} : { to }),
});

function warningsSection({ title, rows, note, retry }: Warnings): DetailListSection {
  return {
    id: 'warnings',
    kind: 'list',
    title,
    placement: 'main',
    priority: 30,
    ...(retry === undefined ? {} : { action: { label: 'Retry', icon: 'refresh' as const, onSelect: retry } }),
    rows: [...rows.map(warningRow), ...(note === undefined ? [] : [{ id: 'note', title: { kind: 'text' as const, text: note } }])],
  };
}

/**
 * The overview's view: what the host draws while the connection is ready. A section that has nothing to say is left out. `placement` is what the page gives the cards of other plugins (`kubernetes/cluster-overview`: the scope key, which is the
 * connection, and the card point with the cluster's facts), which the host draws after these sections; absent, the page places nothing.
 */
export function overviewView(
  { state, facts, attention, workloads, cluster, podStates = [], warnings }: OverviewModel,
  placement?: ClusterPlacement,
  shown: AttentionShown = { all: false, toggle: () => undefined },
): DetailView {
  const sections: ReadonlyArray<DetailSection | undefined> = [
    attentionSection(attention, shown),
    cluster.length === 0 ? undefined : clusterSection(cluster),
    workloads === undefined ? undefined : workloadsSection(workloads),
    podStates.length === 0 ? undefined : podStatesSection(podStates),
    warnings === undefined ? undefined : warningsSection(warnings),
  ];
  return {
    state,
    facts,
    ...(placement === undefined ? {} : { extensionScopeKey: placement.extensionScopeKey }),
    tabs: {
      overview: {
        kind: 'overview',
        sections: sections.filter((section): section is DetailSection => section !== undefined),
        ...(placement === undefined ? {} : { outlets: placement.outlets }),
      },
    },
  };
}
