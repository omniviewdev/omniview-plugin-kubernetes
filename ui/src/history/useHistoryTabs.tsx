import type { ContextV1, DetailSource, DetailTabContent } from '@omniviewdev/runtime/ui/pages/v1';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import { followsChanges } from './follow';
import { HistoryTab } from './HistoryTab';
import { clearedOf, followedOf } from './recording';
import { TopologyTab } from './TopologyTab';
import { useRecording } from './useRecording';
import { TABS } from './words';

// What an object's page offers of the history: a History tab for every kind the host records, and a Topology tab for the kinds that own or run other things. Both are offered only where the page's context has the history handle (a window
// with a history, and a connection the person records) AND the handle tells a page when the history changed AND the host says it follows the object's kind, and on no other ground: the answer that has not come, the one that failed and a kind that is not
// followed all offer nothing, so there is never a tab with nothing true behind it. They are the view's `extraTabs`, and a host that predates them never draws them.

/** The kinds that have a Topology tab: the ones whose objects own other objects or run on others, so a graph around them is the point. */
const TOPOLOGY_KINDS: Readonly<Record<string, true>> = { Pod: true, Deployment: true, StatefulSet: true, DaemonSet: true };

export type HistoryTabsInput = {
  readonly context: ContextV1;
  /** The object as the host names it, once the page has read it: absent before. */
  readonly reference: ResourceReference | undefined;
  readonly name: string;
  /** The kind's name (`Pod`). */
  readonly kind: string;
};

/**
 * The reference the tabs read the history for, held for as long as it names the same object. The page makes a new one each time it renews its record (a watch event, a refetch), and a record that is renewed is not another object: a tab that read
 * again for it would read the history for no change in the history.
 */
function useNamed(reference: ResourceReference | undefined): ResourceReference | undefined {
  const [held, setHeld] = useState(reference);
  if (held === reference || (held !== undefined && reference !== undefined && JSON.stringify(held.address) === JSON.stringify(reference.address))) {
    return held;
  }

  setHeld(reference);
  return reference;
}

/**
 * The page's source with the history's tabs, when they are to be offered, and the source as it was when they are not. Called on every render of the page, in the same order: the one read it makes is the handle's `info`, when the handle is first held and
 * when the host says what it records changed.
 */
export function useHistoryTabs(source: DetailSource, { context, reference: renewed, name, kind }: HistoryTabsInput): DetailSource {
  const { history: handle } = context;
  // The tabs follow the history by the calls that tell a page it changed and by no other, so a handle that has none (one from before them) is one that offers nothing: there is no timer to fall back on.
  const history = followsChanges(handle) ? handle : undefined;
  const recording = useRecording(history);
  const reference = useNamed(renewed);
  if (history === undefined || reference === undefined || source.view === undefined || recording.kind !== 'ready') {
    return source;
  }

  const followed = followedOf(recording.info, reference.address.type);
  if (followed === undefined) {
    return source;
  }

  // A tab is keyed by the object and by the instant the history was cleared at, so that a history that was cleared is a new tab: what it drew of what was deleted is dropped at once, whatever it was reading.
  const key = JSON.stringify([reference.address, clearedOf(recording.info)]);
  const withTopology = Object.hasOwn(TOPOLOGY_KINDS, kind);
  const tabs: Record<string, DetailTabContent> = {
    ...source.view.tabs,
    [TABS.history.id]: { kind: 'custom', fill: true, content: <HistoryTab key={key} history={history} reference={reference} followed={followed} name={name} /> },
    ...(withTopology ? { [TABS.topology.id]: { kind: 'custom', fill: true, content: <TopologyTab key={key} history={history} reference={reference} followed={followed} name={name} historyStart={recording.info.historyStart} /> } satisfies DetailTabContent } : {}),
  };
  return { ...source, view: { ...source.view, extraTabs: [...(source.view.extraTabs ?? []), TABS.history, ...(withTopology ? [TABS.topology] : [])], tabs } };
}
