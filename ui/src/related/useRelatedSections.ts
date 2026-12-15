import type { LinkTarget } from '@omniviewdev/kit';
import type { ContextV1, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import { followsChanges } from '../history/follow';
import { kindNameOf } from '../history/kindNames';
import { followedOf } from '../history/recording';
import { useNamed } from '../history/useHistoryTabs';
import { useRecording } from '../history/useRecording';
import type { ObjectRef } from '../kinds/detail/overview';

import { usedBySection } from './section';
import { POD_TYPE } from './usedBy';
import { useUsedBy } from './useUsedBy';

// What the page of an object adds to its Overview from the host's history of the connection: the cards that follow the OTHER objects of the connection, which the page's own object does not hold. Today the one card is "Used by". The history is the host's
// and optional (a window with none, or a connection the person does not record, gives the page no handle), so a page without it has no card, and one with it has the card only for a kind the host follows: there is nothing true to draw for the rest, and the
// plugin reads no list of Pods or of anything else to draw it from. The same hooks run on every render, in the same order, whether the card is drawn or not.

export type RelatedInput = {
  readonly context: ContextV1;
  /** The object as the host names it, once the page has read it: absent before. */
  readonly reference: ResourceReference | undefined;
  /** The object's kind as the person says it (`ConfigMap`). */
  readonly kind: string;
  /** The object's namespace, from its route. */
  readonly namespace: string | undefined;
  /** Whether this kind of object has the card (the kind's definition says so). */
  readonly usedBy: boolean;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
};

/** The page's source with the cards the history gives it added to its Overview, and the source as it was when there is none to add. */
export function useRelatedSections(source: DetailSource, { context, reference: renewed, kind, namespace, usedBy, resolve }: RelatedInput): DetailSource {
  const { history: handle } = context;
  // The cards follow the history by the calls that tell a page it changed and by no other: a handle that has none is one that offers nothing.
  const history = followsChanges(handle) ? handle : undefined;
  const recording = useRecording(history);
  const reference = useNamed(renewed);
  const key = reference === undefined ? '' : JSON.stringify([reference.address, reference.incarnation]);
  const [shown, setShown] = useState({ key, all: false });
  const followed = recording.kind === 'ready' && reference !== undefined ? followedOf(recording.info, reference.address.type) : undefined;
  const clearing = followed?.state === 'clearing';
  const podsFollowed = recording.kind === 'ready' && followedOf(recording.info, POD_TYPE) !== undefined;
  const offered = usedBy && history !== undefined && source.view !== undefined && followed !== undefined;
  const { read, retry } = useUsedBy({ history, reference, enabled: offered && podsFollowed && !clearing });
  const overview = source.view?.tabs.overview;
  if (!offered || overview?.kind !== 'overview' || source.view === undefined) {
    return source;
  }

  const card = usedBySection({
    read,
    kind,
    namespace: namespace ?? '',
    podsFollowed,
    clearing,
    expanded: shown.key === key && shown.all,
    toggle: () => {
      setShown((held) => ({ key, all: held.key === key ? !held.all : true }));
    },
    retry,
    kindName: kindNameOf,
    resolve,
  });
  return { ...source, view: { ...source.view, tabs: { ...source.view.tabs, overview: { ...overview, sections: [...overview.sections, card] } } } };
}
