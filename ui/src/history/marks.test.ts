import { sceneOf } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { momentText } from './format';
import { historyBanner, historyMarks, topologyBanner, topologyMarks } from './marks';
import type { Followed } from './recording';
import { COVERAGE, POD, POD_REFERENCE, at, neighbourhoodOf } from './testing';
import { TOPOLOGY_SCENE } from './topology';
import type { Topology } from './useTopology';
import type { VersionsRead } from './useVersions';
import { HISTORY, MARKS, TOPOLOGY } from './words';

// What the toolbar of the History tab says, as marks: which glyph for which state, and when there is none. A kind that records everything, over a read that is whole, has none.

const WHOLE: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };

const READY: Extract<VersionsRead, { readonly kind: 'ready' }> = {
  kind: 'ready',
  versions: [],
  next: '',
  coverage: { partial: false, unobserved: [], unobservedTotal: 0, historyStart: '1', beforeHistoryStart: false, skipped: [] },
  truncation: { truncated: false, causes: [] },
  gaps: [],
  gapsRead: 'ready',
  more: 'idle',
};

const idsOf = (followed: Followed, read: VersionsRead) => historyMarks(followed, read).map((mark) => mark.id);

describe('the marks of the History tab', () => {
  it('are none for a kind that records everything over a read that is whole', () => {
    expect(historyMarks(WHOLE, READY)).toEqual([]);
  });

  it('are a shield for a kind that records identity only, and the same glyph that the Graph page draws for it', () => {
    expect(historyMarks({ ...WHOLE, details: 'sensitive' }, READY)).toEqual([{ id: 'sensitive', icon: 'shield', ...MARKS.sensitive }]);
  });

  it('say partial once, with every cause as a sentence of its tip, in the colour of what needs a look only when a read was not whole', () => {
    const kind = historyMarks({ ...WHOLE, details: 'undeclared', state: 'incomplete' }, READY);
    expect(kind).toEqual([{ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: `${HISTORY.state.undeclared} ${HISTORY.state.incomplete}`, tone: undefined }]);

    const read = historyMarks({ ...WHOLE, details: 'undeclared' }, { ...READY, gapsRead: 'cut' });
    expect(read).toHaveLength(1);
    expect(read[0]).toMatchObject({ icon: 'circle-half', detail: `${HISTORY.state.undeclared} ${HISTORY.state.gaps}`, tone: 'warning' });
  });

  it('say partial, in the colour of a warning, for a read that left a connection out, with its sentence after the others', () => {
    const left: typeof READY = { ...READY, coverage: { ...READY.coverage, skipped: [{ plugin: 'example', connection: 'north', reason: 'notPermitted' }] } };

    expect(historyMarks(WHOLE, left)).toEqual([{ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: HISTORY.state.skipped, tone: 'warning' }]);
    expect(historyMarks({ ...WHOLE, details: 'undeclared' }, left)[0]).toMatchObject({ detail: `${HISTORY.state.undeclared} ${HISTORY.state.skipped}`, tone: 'warning' });
  });

  it('say not observed once, for a kind that was interrupted and for a connection that is down, with both sentences when both are so', () => {
    expect(historyMarks({ ...WHOLE, state: 'interrupted', connected: false }, READY)).toEqual([{ id: 'not-observed', icon: 'eye-off', tone: 'warning', label: MARKS.notObserved.label, detail: `${HISTORY.state.interrupted} ${HISTORY.state.disconnected}` }]);
    expect(idsOf({ ...WHOLE, connected: false }, READY)).toEqual(['not-observed']);
  });

  it('turn a glyph for a kind that has begun to be followed, except while the list itself is the starting state', () => {
    expect(idsOf({ ...WHOLE, state: 'starting' }, READY)).toEqual(['starting']);
    expect(idsOf({ ...WHOLE, state: 'starting' }, { kind: 'starting' })).toEqual([]);
  });

  it('keep their order: what the kind records, how far to trust it, whether anything is watching, whether it has begun', () => {
    expect(idsOf({ state: 'starting', details: 'sensitive', partial: false, connected: false }, { ...READY, gapsRead: 'failed' })).toEqual(['sensitive', 'partial', 'not-observed', 'starting']);
  });
});

describe('the banner of the History tab', () => {
  it('is the next page that could not be read, with the way to ask again, and nothing else', () => {
    const retry = () => undefined;
    expect(historyBanner({ ...READY, more: 'failed' }, retry)).toEqual({ id: 'more', tone: 'warning', title: HISTORY.notices.more, action: { label: HISTORY.retry, run: retry } });
    expect(historyBanner({ ...READY, more: 'loading' }, retry)).toBeUndefined();
    expect(historyBanner({ ...READY, gapsRead: 'failed', truncation: { truncated: true, causes: ['rows'] } }, retry)).toBeUndefined();
    expect(historyBanner({ kind: 'failed' }, retry)).toBeUndefined();
  });
});

// The banner and the marks of the Topology tab say what the Graph page says of the same states: the glyph of what was missing in the banner, and a mark only for what neither the banner nor the canvas says.

const THEN = at('2026-12-03T12:00:00Z');
const kindName = (type: string): string => type;
const UNOBSERVED = { partial: true, unobserved: [{ type: POD, scope: '' }], unobservedTotal: 1 };
const SKIPPED = { skipped: [{ plugin: 'example', connection: 'north', reason: 'neverRecorded' }] } as const;

/** A Topology as the builders read it: the time, the graph of a read whose coverage is as given, and a strip whose changes are as given. */
function topologyOf(time: string, coverage: Partial<typeof COVERAGE> = {}, changes: Topology['axis']['changes'] = { kind: 'loading' }): Pick<Topology, 'at' | 'axis' | 'graph' | 'setAt' | 'retryAxis'> {
  const neighbourhood = neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }], [], { coverage: { ...COVERAGE, ...coverage } });
  const scene = sceneOf(neighbourhood, { ...TOPOLOGY_SCENE, kindName });
  return { at: time, graph: { kind: 'ready', scene, neighbourhood }, axis: { coverage: { kind: 'loading' }, changes }, setAt: () => undefined, retryAxis: () => undefined };
}

describe('the banner of the Topology tab', () => {
  it('is none over the live graph, and over a past one that was fully observed it is the time with the way back, in the colour of information and with no glyph', () => {
    expect(topologyBanner(topologyOf('live'), 'observed')).toBeUndefined();

    const past = topologyBanner(topologyOf(THEN), 'observed');
    expect(past).toMatchObject({ id: 'past', tone: 'info', title: momentText(THEN), description: TOPOLOGY.banners.past });
    expect(past?.icon).toBeUndefined();
  });

  it('draws a time that was not fully observed with the glyph of what was missing, in the colour of a warning, as the Graph page does', () => {
    const watching = topologyOf(THEN);

    expect(topologyBanner(watching, 'not-observed')).toMatchObject({ id: 'gap', tone: 'warning', icon: 'eye-off', description: TOPOLOGY.reasons.gap });
    expect(topologyBanner(watching, 'before-start')).toMatchObject({ id: 'before-start', tone: 'warning', icon: 'history', description: TOPOLOGY.reasons.beforeStart });
    expect(topologyBanner(watching, 'partial')).toMatchObject({ id: 'partial', tone: 'warning', icon: 'circle-half', description: TOPOLOGY.reasons.partial });
  });

  it('takes what the read says too (it ends before the history starts, or kinds around the object were not observed), and a read that is only marked partial, with no kind named, is not a reason', () => {
    expect(topologyBanner(topologyOf(THEN, { beforeHistoryStart: true }), 'observed')).toMatchObject({ id: 'before-start', icon: 'history' });
    expect(topologyBanner(topologyOf(THEN, UNOBSERVED), 'observed')).toMatchObject({ id: 'partial', icon: 'circle-half' });
    expect(topologyBanner(topologyOf(THEN, { partial: true }), 'observed')).toMatchObject({ id: 'past', tone: 'info' });
  });

  it('takes a connection the read left out as a reason, with its own sentence, after what the read says of kinds', () => {
    expect(topologyBanner(topologyOf(THEN, SKIPPED), 'observed')).toMatchObject({ id: 'partial', tone: 'warning', icon: 'circle-half', description: TOPOLOGY.reasons.skipped });
    expect(topologyBanner(topologyOf(THEN, { ...UNOBSERVED, ...SKIPPED }), 'observed')).toMatchObject({ id: 'partial', description: TOPOLOGY.reasons.partial });
  });

  it('says a gap before a time before the start, and that before what is partial', () => {
    const everything = topologyOf(THEN, { ...UNOBSERVED, beforeHistoryStart: true });

    expect(topologyBanner(everything, 'not-observed')?.id).toBe('gap');
    expect(topologyBanner(everything, 'observed')?.id).toBe('before-start');
    expect(topologyBanner(topologyOf(THEN, UNOBSERVED), 'observed')?.id).toBe('partial');
  });

  it('is the changes of the strip that could not be read, with a retry, over the live graph, and never over a past one', () => {
    expect(topologyBanner(topologyOf('live', {}, { kind: 'failed' }), 'observed')).toMatchObject({ id: 'changes', tone: 'warning', title: TOPOLOGY.banners.changes, description: TOPOLOGY.reasons.changes });
    expect(topologyBanner(topologyOf(THEN, {}, { kind: 'failed' }), 'observed')?.id).toBe('past');
  });
});

describe('the marks of the Topology tab', () => {
  const WHOLE_RECORD: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };

  it('say partial for kinds around the object that were not observed, in the colour of a warning, over the live graph, where nothing else says it', () => {
    expect(topologyMarks(topologyOf('live', UNOBSERVED), WHOLE_RECORD, undefined)).toEqual([{ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: TOPOLOGY.reasons.partial, tone: 'warning' }]);
  });

  it('say partial for a connection the read left out, over the live graph, and say nothing of it when the banner does', () => {
    expect(topologyMarks(topologyOf('live', SKIPPED), WHOLE_RECORD, undefined)).toEqual([{ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: TOPOLOGY.reasons.skipped, tone: 'warning' }]);

    const past = topologyOf(THEN, SKIPPED);
    expect(topologyMarks(past, WHOLE_RECORD, topologyBanner(past, 'observed'))).toEqual([]);
  });

  it('say nothing of it when the banner does: a time that was not fully observed is its glyph and the hatching of the frame, and not a mark as well', () => {
    const past = topologyOf(THEN, UNOBSERVED);

    expect(topologyMarks(past, WHOLE_RECORD, topologyBanner(past, 'not-observed'))).toEqual([]);
    expect(topologyMarks(past, WHOLE_RECORD, topologyBanner(past, 'observed'))).toEqual([]);
  });

  it('keep saying that a kind is listed scope by scope, since no time changes that, and say both when both hold', () => {
    const scoped: Followed = { ...WHOLE_RECORD, partial: true };
    const past = topologyOf(THEN, UNOBSERVED);

    expect(topologyMarks(past, scoped, topologyBanner(past, 'not-observed'))).toEqual([{ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: TOPOLOGY.reasons.scopes }]);
    expect(topologyMarks(topologyOf('live', UNOBSERVED), scoped, undefined)[0]).toMatchObject({ detail: `${TOPOLOGY.reasons.partial} ${TOPOLOGY.reasons.scopes}`, tone: 'warning' });
  });

  it('say that the changes of the strip could not be read when the banner is the past, and not when the banner says it', () => {
    const past = topologyOf(THEN, {}, { kind: 'failed' });
    const live = topologyOf('live', {}, { kind: 'failed' });

    expect(topologyMarks(past, WHOLE_RECORD, topologyBanner(past, 'observed')).map((mark) => mark.id)).toEqual(['changes']);
    expect(topologyMarks(live, WHOLE_RECORD, topologyBanner(live, 'observed'))).toEqual([]);
  });
});
