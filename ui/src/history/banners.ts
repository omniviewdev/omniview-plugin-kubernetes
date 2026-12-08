import type { TimeBand } from '@omniviewdev/kit';

import { momentText } from './format';
import type { Followed } from './recording';
import type { Topology } from './useTopology';
import { NOTICE, TOPOLOGY } from './words';

/** One notice above the graph: what it says, how much it matters, and the one thing a person can do about it. */
export type Banner = { readonly id: string; readonly tone: 'info' | 'warning'; readonly title: string; readonly text: string; readonly action?: { readonly label: string; readonly run: () => void } };

/**
 * What the Topology tab has to say about what is drawn: the time it is of (a time in the past, or one in which nothing was observed, with the way back to live), and what makes the graph and the strip less than the whole truth (partly
 * observed, cut by a bound, a read that failed). `where` is what the strip says of the instant. Pure.
 */
export function bannersOf(topology: Topology, followed: Followed, where: TimeBand['kind'] | 'unknown'): readonly Banner[] {
  const banners: Banner[] = [];
  const { graph, axis, at } = topology;
  const live = {
    label: TOPOLOGY.banners.past.live,
    run: () => {
      topology.setAt('live');
    },
  };
  if (at !== 'live') {
    const moment = momentText(at);
    banners.push(
      where === 'not-observed'
        ? { id: 'gap', tone: 'warning', title: TOPOLOGY.banners.gap.title, text: TOPOLOGY.banners.gap.text(moment), action: live }
        : { id: 'past', tone: 'info', title: TOPOLOGY.banners.past.title, text: TOPOLOGY.banners.past.text(moment), action: live },
    );
  }

  if (graph.kind === 'ready') {
    if (graph.neighbourhood.coverage.partial) {
      banners.push({ id: 'partial', tone: 'warning', ...TOPOLOGY.banners.partial });
    }

    if (followed.partial) {
      banners.push({ id: 'scopes', tone: 'info', ...TOPOLOGY.banners.scopes });
    }

    const { truncation } = graph.neighbourhood;
    if (truncation.truncated) {
      // The tab asks for a few steps around the object: that the host found more beyond them is not a read that was cut short, and it is said as that.
      const depthOnly = truncation.causes.length === 1 && truncation.causes[0] === 'depth';
      banners.push(depthOnly ? { id: 'depth', tone: 'info', ...TOPOLOGY.banners.depth } : { id: 'cut', tone: 'warning', ...TOPOLOGY.banners.cut });
    }
  }

  if (axis.changes.kind === 'failed') {
    banners.push({ id: 'changes', tone: 'warning', title: TOPOLOGY.banners.changes.title, text: TOPOLOGY.banners.changes.text, action: { label: TOPOLOGY.banners.retry, run: topology.retryAxis } });
  }

  if (axis.coverage.kind === 'failed') {
    banners.push({ id: 'coverage', tone: 'warning', title: NOTICE.gaps.title, text: TOPOLOGY.axis.notRead, action: { label: TOPOLOGY.banners.retry, run: topology.retryAxis } });
  }

  return banners;
}
