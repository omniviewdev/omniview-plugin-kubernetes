import type { Cell, StatusCell } from '@omniviewdev/kit';
import type { DetailListRow, DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';

import { utcStamp } from '../kinds/detail/text';
import { none } from '../kinds/display';

import type { Attention, AttentionRow, Mark } from './model';

// Needs attention as the host draws it, on both pages that have it. The section is a number of places of two lines, whatever it has to say, so that nothing below it moves while the answer comes and rows come and go.

const PLACES = 4;
/** An empty line: a row without a detail is one line high. */
const BLANK = '\u00a0';

/** What comes before a row's title: the glyph of its role beside its word. */
const LEADS: Readonly<Record<Mark, StatusCell>> = {
  error: { kind: 'status', label: 'Error', role: 'error' },
  attention: { kind: 'status', label: 'Attention', role: 'attention' },
  unchecked: { kind: 'status', label: 'Unknown', role: 'stopped' },
  checking: { kind: 'status', label: 'Checking', role: 'progress' },
  muted: { kind: 'status', label: 'Muted', role: 'stopped' },
  healthy: { kind: 'status', label: 'Healthy', role: 'healthy' },
};

/** A fact that is not current says so: the age of its last read is the row's trailing value, kept current by the host's one age clock, and the instant is in the row's tip. */
function listRow({ id, mark, title, detail, to, members, tip }: AttentionRow): DetailListRow {
  const stale = detail?.stale;
  const read = stale?.at;
  const said = stale === undefined ? tip : read === undefined ? 'Not current: last read at an unknown time' : `Not current: last read ${utcStamp(read) ?? ''}`;
  const meta: Cell | undefined = stale !== undefined
    ? (read === undefined ? none('Read at an unknown time') : { kind: 'age', at: read })
    : members === undefined ? undefined : { kind: 'text', text: members.toLocaleString('en-US') };
  return {
    id,
    lead: LEADS[mark],
    title: { kind: 'text', text: title },
    detail: detail === undefined || detail.text === '' ? BLANK : detail.text,
    ...(meta === undefined ? {} : { meta }),
    ...(said === undefined || said === '' ? {} : { tip: said }),
    ...(to === undefined ? {} : { to }),
  };
}

/** Whether the person asked for the rows past the places, and how they ask. */
export type AttentionShown = { readonly all: boolean; readonly toggle: () => void };

export function attentionSection({ found, said, count, retry }: Attention, { all, toggle }: AttentionShown, priority: number): DetailListSection {
  const total = found.length + said.length;
  const more = total > PLACES;
  // What was not checked stands beside what was found, never behind it: it has its places, and one is left for what was found.
  const kept = said.slice(0, found.length === 0 ? PLACES : PLACES - 1);
  const rows = (all ? [...found, ...said] : [...found.slice(0, PLACES - kept.length), ...kept]).map(listRow);
  // One action fits the heading. A read that failed is asked again by the page's Refresh too.
  const action = more
    ? { label: all ? 'Show fewer' : `Show all ${total.toLocaleString('en-US')}`, onSelect: toggle }
    : retry === undefined ? undefined : { label: 'Retry', icon: 'refresh' as const, onSelect: retry };
  const blank = Array.from({ length: Math.max(0, PLACES - rows.length) }, (_, at): DetailListRow => ({ id: `blank-${String(at)}`, title: { kind: 'text', text: BLANK }, detail: BLANK }));
  return {
    id: 'attention',
    kind: 'list',
    title: 'Needs attention',
    placement: 'main',
    priority,
    ...(count === undefined ? {} : { count }),
    ...(action === undefined ? {} : { action }),
    rows: [...rows, ...blank],
  };
}
