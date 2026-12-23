import type { DetailSource, DetailTabContent } from '@omniviewdev/runtime/ui/pages/v1';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';

import { HistoryTab } from './HistoryTab';
import type { PageGraph } from './pageGraph';
import { clearedOf, followedOf } from './recording';
import { TopologyTab } from './TopologyTab';
import { useNamed } from './useNamed';
import { useRecording } from './useRecording';
import { TABS } from './words';

// What an object's page offers of the history: a History tab for every kind the host records, and a Topology tab for the kinds that own or run other things. Both are offered only where the page's context has the history handle (a window
// with a history, and a connection the person records) AND the handle tells a page when the history changed AND the host says it follows the object's kind, and on no other ground: the answer that has not come, the one that failed and a kind that is not
// followed all offer nothing, so there is never a tab with nothing true behind it. They are the view's `extraTabs`, and a host that predates them never draws them.

/** The kinds that have a Topology tab: the ones whose objects own other objects or run on others, so a graph around them is the point. */
const TOPOLOGY_KINDS: Readonly<Record<string, true>> = { Pod: true, Deployment: true, StatefulSet: true, DaemonSet: true };

export type HistoryTabsInput = {
  /** The graph of the connection the page is read in, when it has one. */
  readonly graph: PageGraph | undefined;
  /** The object as the host names it, once the page has read it: absent before. */
  readonly reference: ResourceReference | undefined;
  readonly name: string;
  /** The kind's name (`Pod`). */
  readonly kind: string;
};

/**
 * The page's source with the history's tabs, when they are to be offered, and the source as it was when they are not. Called on every render of the page, in the same order: the one read it makes is the handle's `info`, when the handle is first held and
 * when the host says what it records changed.
 */
export function useHistoryTabs(source: DetailSource, { graph, reference: renewed, name, kind }: HistoryTabsInput): DetailSource {
  const recording = useRecording(graph);
  const reference = useNamed(renewed);
  if (graph === undefined || reference === undefined || source.view === undefined || recording.kind !== 'ready') {
    return source;
  }

  const followed = followedOf(recording.info, reference.address.type);
  if (followed === undefined) {
    return source;
  }

  // Drop what the tabs held when the object was replaced or its history was cleared.
  const key = JSON.stringify([reference.address, reference.incarnation, clearedOf(recording.info)]);
  const withTopology = Object.hasOwn(TOPOLOGY_KINDS, kind);
  const tabs: Record<string, DetailTabContent> = {
    ...source.view.tabs,
    [TABS.history.id]: { kind: 'custom', fill: true, content: <HistoryTab key={key} graph={graph} reference={reference} followed={followed} name={name} /> },
    ...(withTopology ? { [TABS.topology.id]: { kind: 'custom', fill: true, content: <TopologyTab key={key} page={graph} reference={reference} followed={followed} name={name} historyStart={recording.info.historyStart} /> } satisfies DetailTabContent } : {}),
  };
  return { ...source, view: { ...source.view, extraTabs: [...(source.view.extraTabs ?? []), TABS.history, ...(withTopology ? [TABS.topology] : [])], tabs } };
}
