import type { PanelCardV1, PanelSessionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { KINDS } from '../kinds';
import { podDefinition } from '../kinds/pods/definition';

// What the plugin says on the card of a Logs session it opened (`contributionV1.panel.sessions.logs.card`): where the resource is. The host draws the kind, the resource as a link back to its page, the sources the
// session streams ("20 of 340 streaming") and the state in the words of a log; a member the plugin leaves out stays the host's, and one it gives replaces the host's whole (`facts` is one list: what the host would say of
// a pause goes when this gives rows, and the sources come after it). The rows are the mock's for a session of a Kubernetes target, Connection and Namespace, and, for a workload, its Kind. The session says the
// connection as its scope and the resource as its route, so the card needs nothing but the session the host hands it. One card serves every session the plugin opens, and tells a Pod's from a workload's by the page of the
// resource, which is the route's: a Pod's card says no Kind, since the resource it links to reads "Pod cart-api", and a workload's says which of the five it is.

/** The Kind of the workload the page is the page of, as the registry spells it; none for a Pod, whose card names no Kind, and for a page that is none of the plugin's kinds. */
function kindOf(page: string | undefined): string {
  if (page === undefined || page === podDefinition.detail.page) {
    return '';
  }

  return KINDS.find((kind) => kind.detail?.page === page)?.kind ?? '';
}

export function logsCard({ scope, route }: PanelSessionV1): PanelCardV1 {
  const facts = [
    ['Connection', scope],
    ['Namespace', route?.params.namespace ?? ''],
    ['Kind', kindOf(route?.page)],
  ] as const;
  // A fact with no text is left out by the host as well; a row that says nothing is not written.
  return { facts: facts.filter(([, text]) => text !== '') };
}
