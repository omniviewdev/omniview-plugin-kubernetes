import type { LinkTarget } from '@omniviewdev/kit';
import type { DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import { kindNameOf } from '../history/kindNames';
import type { PageGraph } from '../history/pageGraph';
import { followedOf } from '../history/recording';
import { useNamed } from '../history/useNamed';
import { hadHistory, hasHistory, useRecording } from '../history/useRecording';
import type { ObjectRef } from '../kinds/detail/overview';

import { usedByKindSection } from './byKind';
import type { UsedByPlan } from './plan';
import { usedBySection } from './section';
import { GATEWAY_TYPE, POD_TYPE } from './usedBy';
import { useUsedBy } from './useUsedBy';

// What the page of an object adds to its Overview from the host's history of the connection: the cards that follow the OTHER objects of the connection, which the page's own object does not hold. Today the one card is "Used by". The history is the host's
// and optional (a window with none, or a connection the person does not record, gives the page no handle), so a page without it has no card, and one with it has the card only for a kind the host follows: there is nothing true to draw for the rest, and the
// plugin reads no list of Pods or of anything else to draw it from. The same hooks run on every render, in the same order, whether the card is drawn or not.

export type RelatedInput = {
  /** The graph of the connection the page is read in, when it has one. */
  readonly graph: PageGraph | undefined;
  /** The object as the host names it, once the page has read it: absent before. */
  readonly reference: ResourceReference | undefined;
  /** The card of this object, or nothing when its kind has none (the kind's definition says so) or the object is bound to none. */
  readonly usedBy: UsedByPlan | undefined;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** The types the connection's catalog lists, and the notable API groups its cluster has installed, each once known: what says that a kind does not exist there. */
  readonly catalog?: ReadonlyArray<{ readonly type: string }> | undefined;
  readonly capabilities?: readonly string[] | undefined;
};

/** The page's source with the cards the history gives it added to its Overview, and the source as it was when there is none to add. */
export function useRelatedSections(source: DetailSource, { graph: given, reference: renewed, usedBy: plan, resolve, catalog, capabilities }: RelatedInput): DetailSource {
  // A kind with no card (no plan) holds no graph: it reads nothing of it, not even what it records.
  const graph = plan === undefined ? undefined : given;
  const recording = useRecording(graph);
  // What the history is read for: the page's own object, or the one it is bound to, held for as long as it names the same object.
  const reference = useNamed(plan?.reference ?? renewed);
  const key = reference === undefined ? '' : JSON.stringify([reference.address, reference.incarnation]);
  const [shown, setShown] = useState({ key, all: false });
  const followed = recording.kind === 'ready' && reference !== undefined ? followedOf(recording.info, reference.address.type) : undefined;
  const clearing = followed?.state === 'clearing';
  const usersFollowed = recording.kind === 'ready' && followedOf(recording.info, POD_TYPE) !== undefined;
  // The card of a row for each kind stands from the page's first frame and says of what the host does not record that it is not; the list of users is drawn only where the host records the object's kind. Neither is drawn where the connection has no
  // history at all, as no other card of it is: until the host has answered, the card goes by what it said last, so that it does not come and go.
  const byKind = plan?.byKind === true;
  const offered = plan !== undefined && source.view !== undefined && graph !== undefined && (byKind ? (recording.kind === 'ready' ? hasHistory(recording.info) : hadHistory(graph)) : followed !== undefined);
  const { read, retry } = useUsedBy({ graph, reference, enabled: offered && followed !== undefined && (byKind || usersFollowed) && !clearing, mayBeAbsent: byKind });
  const overview = source.view?.tabs.overview;
  if (!offered || overview?.kind !== 'overview' || source.view === undefined) {
    return source;
  }

  const expanded = shown.key === key && shown.all;
  const toggle = () => {
    setShown((held) => ({ key, all: held.key === key ? !held.all : true }));
  };
  const card = byKind
    ? usedByKindSection({
        recording,
        followed: followed !== undefined,
        clearing,
        read,
        pluginID: graph.pluginID,
        connection: graph.route.connection,
        namespace: plan.reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value ?? '',
        expanded,
        priority: plan.priority,
        toggle,
        retry,
        resolve,
        // A kind the cluster does not have has no row. The catalog is read before the object is, so the row does not come and go; a group that is installed and does not answer is in the capabilities and not in the catalog.
        gateways: catalog === undefined || catalog.some(({ type }) => type === GATEWAY_TYPE) || capabilities?.includes('gateway-api') === true,
      })
    : usedBySection({ read, subject: plan.subject, scope: plan.scope, qualified: plan.qualified, usersFollowed, clearing, expanded, toggle, retry, kindName: kindNameOf, resolve });
  return { ...source, view: { ...source.view, tabs: { ...source.view.tabs, overview: { ...overview, sections: [...overview.sections, card] } } } };
}
