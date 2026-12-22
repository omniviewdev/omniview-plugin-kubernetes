import type { LinkTarget } from '@omniviewdev/kit';
import type { ContextV1, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import { followsChanges } from '../history/follow';
import { kindNameOf } from '../history/kindNames';
import { followedOf } from '../history/recording';
import { useNamed } from '../history/useNamed';
import { useRecording } from '../history/useRecording';
import type { ObjectRef } from '../kinds/detail/overview';

import type { UsedByPlan } from './plan';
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
  /** The card of this object, or nothing when its kind has none (the kind's definition says so) or the object is bound to none. */
  readonly usedBy: UsedByPlan | undefined;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
};

/** The page's source with the cards the history gives it added to its Overview, and the source as it was when there is none to add. */
export function useRelatedSections(source: DetailSource, { context, reference: renewed, usedBy: plan, resolve }: RelatedInput): DetailSource {
  const { history: handle } = context;
  // The cards follow the history by the calls that tell a page it changed and by no other: a handle that has none is one that offers nothing. A kind with no card (no plan) holds no handle: it reads nothing of the history, not even what it records.
  const history = plan !== undefined && followsChanges(handle) ? handle : undefined;
  const recording = useRecording(history);
  // What the history is read for: the page's own object, or the one it is bound to, held for as long as it names the same object.
  const reference = useNamed(plan?.reference ?? renewed);
  const key = reference === undefined ? '' : JSON.stringify([reference.address, reference.incarnation]);
  const [shown, setShown] = useState({ key, all: false });
  const followed = recording.kind === 'ready' && reference !== undefined ? followedOf(recording.info, reference.address.type) : undefined;
  const clearing = followed?.state === 'clearing';
  const usersFollowed = recording.kind === 'ready' && followedOf(recording.info, POD_TYPE) !== undefined;
  const offered = plan !== undefined && history !== undefined && source.view !== undefined && followed !== undefined;
  const { read, retry } = useUsedBy({ history, reference, enabled: offered && usersFollowed && !clearing });
  const overview = source.view?.tabs.overview;
  if (!offered || overview?.kind !== 'overview' || source.view === undefined) {
    return source;
  }

  const card = usedBySection({
    read,
    subject: plan.subject,
    scope: plan.scope,
    qualified: plan.qualified,
    usersFollowed,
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
