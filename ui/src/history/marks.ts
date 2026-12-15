import type { BadgeProps, TimeBand } from '@omniviewdev/kit';
import type { GraphHistoryNeighbourhood } from '@omniviewdev/runtime/ui/v2';

import { momentText } from './format';
import type { Followed } from './recording';
import type { Topology } from './useTopology';
import type { VersionsRead } from './useVersions';
import { HISTORY, MARKS, TOPOLOGY } from './words';

// What the toolbar of each tab says of the read it draws, as marks and not as sentences: a state is a glyph with a name (a `Badge`), and the sentence is its tip. Not everything is a mark: a stretch nobody observed is the list's hatched
// divider, a read that was cut is the plus of the count, and the start of the history is the list's own tick. At most one banner stands over a tab at a time, for what a person must act on or what makes the view the past. Pure.

/** A mark of the toolbar: the props of the `Badge` that draws it, and a key. */
export type BadgeSpec = Pick<BadgeProps, 'label' | 'detail' | 'icon' | 'count' | 'atLeast' | 'tone' | 'pulse' | 'spin'> & { readonly id: string };

/** The one banner over a tab: a time or a few words, a glyph when what it says is a state, the one thing a person can do about it, and how much it matters. Its sentence is its description and its tip, not text on the page. */
export type Banner = {
  readonly id: string;
  readonly tone: 'info' | 'warning';
  readonly title: string;
  readonly icon?: BadgeProps['icon'];
  readonly description?: string;
  readonly action: { readonly label: string; readonly run: () => void };
};

/** The sentences of one mark that has several causes, in one text: the tip says each. */
const said = (sentences: readonly string[]): string => sentences.join(' ');

/**
 * The marks of the History tab's toolbar, in the order they are read: what the kind records (sensitive: identity and relationships only), how far to trust what it holds (partial: facts as last known, stretches that could not be read),
 * and whether anything is watching now (not observed: the kind is interrupted or the connection is down; starting). A kind that records everything, over a read that is whole, has none.
 */
export function historyMarks(followed: Followed, read: VersionsRead): readonly BadgeSpec[] {
  const marks: BadgeSpec[] = [];
  if (followed.details === 'sensitive') {
    marks.push({ id: 'sensitive', icon: 'shield', ...MARKS.sensitive });
  }

  const partial: string[] = [];
  if (followed.details === 'undeclared') {
    partial.push(HISTORY.state.undeclared);
  }

  if (followed.state === 'incomplete') {
    partial.push(HISTORY.state.incomplete);
  }

  const gapsUnread = read.kind === 'ready' && read.gapsRead !== 'ready';
  if (gapsUnread) {
    partial.push(HISTORY.state.gaps);
  }

  const skipped = read.kind === 'ready' && read.coverage.skipped.length > 0;
  if (skipped) {
    partial.push(HISTORY.state.skipped);
  }

  if (partial.length > 0) {
    marks.push({ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: said(partial), tone: gapsUnread || skipped ? 'warning' : undefined });
  }

  const unobserved: string[] = [];
  if (followed.state === 'interrupted') {
    unobserved.push(HISTORY.state.interrupted);
  }

  if (!followed.connected) {
    unobserved.push(HISTORY.state.disconnected);
  }

  if (unobserved.length > 0) {
    marks.push({ id: 'not-observed', icon: 'eye-off', tone: 'warning', label: MARKS.notObserved.label, detail: said(unobserved) });
  }

  if (followed.state === 'starting' && read.kind !== 'starting') {
    marks.push({ id: 'starting', icon: 'loader-circle', spin: true, tone: 'info', ...MARKS.starting });
  }

  return marks;
}

/** The one banner of the History tab: the next page of versions could not be read, and the person may ask again. */
export function historyBanner(read: VersionsRead, retry: () => void): Banner | undefined {
  return read.kind === 'ready' && read.more === 'failed' ? { id: 'more', tone: 'warning', title: HISTORY.notices.more, action: { label: HISTORY.retry, run: retry } } : undefined;
}

/**
 * What is not fully observed about an instant, as the banner draws it: the glyph of what was missing and the sentence that says it. The strip says it of the instant (a stretch nobody observed, a time before the history starts, a stretch of only some
 * kinds), and so does the read (it ends before the history starts, or kinds around the object were not observed). The same order and the same glyphs as on the Graph page.
 */
function unseen(where: TimeBand['kind'] | 'unknown', coverage: GraphHistoryNeighbourhood['coverage'] | undefined): Pick<Banner, 'id' | 'icon' | 'description'> | undefined {
  if (where === 'not-observed') {
    return { id: 'gap', icon: 'eye-off', description: TOPOLOGY.reasons.gap };
  }

  if (where === 'before-start' || coverage?.beforeHistoryStart === true) {
    return { id: 'before-start', icon: 'history', description: TOPOLOGY.reasons.beforeStart };
  }

  if (where === 'partial' || (coverage?.partial === true && coverage.unobserved.length > 0)) {
    return { id: 'partial', icon: 'circle-half', description: TOPOLOGY.reasons.partial };
  }

  if (coverage !== undefined && coverage.skipped.length > 0) {
    return { id: 'partial', icon: 'circle-half', description: TOPOLOGY.reasons.skipped };
  }

  return undefined;
}

/**
 * The one banner of the Topology tab: the time the graph is of, when it is not now, with the way back to live (in the colour of a warning, with the glyph of what was missing, when that time was not fully observed), else the changes of the
 * strip that could not be read, with a retry. `where` is what the strip says of the instant.
 */
export function topologyBanner(topology: Pick<Topology, 'at' | 'axis' | 'graph' | 'setAt' | 'retryAxis'>, where: TimeBand['kind'] | 'unknown'): Banner | undefined {
  const { axis, at, graph } = topology;
  if (at !== 'live') {
    const lost = unseen(where, graph.kind === 'ready' ? graph.neighbourhood.coverage : undefined);
    return {
      id: lost?.id ?? 'past',
      tone: lost === undefined ? 'info' : 'warning',
      title: momentText(at),
      icon: lost?.icon,
      description: lost?.description ?? TOPOLOGY.banners.past,
      action: {
        label: TOPOLOGY.banners.live,
        run: () => {
          topology.setAt('live');
        },
      },
    };
  }

  return axis.changes.kind === 'failed'
    ? { id: 'changes', tone: 'warning', title: TOPOLOGY.banners.changes, description: TOPOLOGY.reasons.changes, action: { label: TOPOLOGY.banners.retry, run: topology.retryAxis } }
    : undefined;
}

/**
 * The marks of the Topology tab's toolbar: what makes the graph less than the whole truth, and the changes of the strip when a banner for the past stands over them. A mark says only what neither the banner nor the canvas says: a time that was not
 * fully observed is the banner's glyph and the hatching of the frame, so the kinds that were not observed at that time are not a mark too; a kind that is listed scope by scope is one, since no time changes that.
 */
export function topologyMarks(topology: Pick<Topology, 'graph' | 'axis'>, followed: Followed, banner: Banner | undefined): readonly BadgeSpec[] {
  const marks: BadgeSpec[] = [];
  const { graph, axis } = topology;

  const partial: string[] = [];
  const unobserved = graph.kind === 'ready' && graph.neighbourhood.coverage.partial && banner?.icon === undefined;
  if (unobserved) {
    partial.push(TOPOLOGY.reasons.partial);
  }

  const skipped = graph.kind === 'ready' && graph.neighbourhood.coverage.skipped.length > 0 && banner?.icon === undefined;
  if (skipped) {
    partial.push(TOPOLOGY.reasons.skipped);
  }

  if (graph.kind === 'ready' && followed.partial) {
    partial.push(TOPOLOGY.reasons.scopes);
  }

  if (partial.length > 0) {
    marks.push({ id: 'partial', icon: 'circle-half', label: MARKS.partial.label, detail: said(partial), tone: unobserved || skipped ? 'warning' : undefined });
  }

  if (axis.changes.kind === 'failed' && banner?.id !== 'changes') {
    marks.push({ id: 'changes', icon: 'triangle-alert', tone: 'warning', label: TOPOLOGY.banners.changes, detail: TOPOLOGY.reasons.changes });
  }

  return marks;
}

/**
 * What the status line under the strip counts: the resources and the relationships that are drawn. A read that was cut says so with a plus, a warning when a bound stopped it, and a quiet plus when it only stopped at the depth the tab asks
 * for. Nothing when no graph is drawn.
 */
export function topologyCounts(topology: Topology): readonly BadgeSpec[] {
  const { graph } = topology;
  if (graph.kind !== 'ready') {
    return [];
  }

  const { scene, neighbourhood } = graph;
  const { truncation } = neighbourhood;
  const depthOnly = truncation.truncated && truncation.causes.length === 1 && truncation.causes[0] === 'depth';
  const cut = truncation.truncated && !depthOnly;
  return [
    {
      id: 'resources',
      icon: 'boxes',
      count: scene.nodes.length,
      atLeast: truncation.truncated,
      tone: cut ? 'warning' : undefined,
      label: TOPOLOGY.counts.resources.label,
      detail: depthOnly ? TOPOLOGY.counts.resources.depth : cut ? TOPOLOGY.counts.resources.cut : undefined,
    },
    { id: 'relationships', icon: 'waypoints', count: scene.edges.length, atLeast: cut, tone: cut ? 'warning' : undefined, label: TOPOLOGY.counts.relationships.label },
  ];
}
