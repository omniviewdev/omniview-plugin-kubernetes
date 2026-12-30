import { typeOf, type KindDefinition } from '../definition';

import { namespaceOverview } from './detail';
import { namespaceListing } from './listing';
import type { NamespaceRow } from './row';
import { useNamespaceSections } from './useNamespaceSections';

// Declared here as in every definition, which the Go tests read from this file; the listing (`./listing.ts`) declares the same.
const identity = { group: '', version: 'v1', resource: 'namespaces' } as const;

export const namespaceDefinition: KindDefinition<NamespaceRow> = {
  ...namespaceListing,
  identity,
  type: typeOf(identity),
  severalConnections: true,
  // The page of one Namespace (`./detail.ts`), drawn by the generic detail page. It lives in no namespace: its route is its name.
  detail: {
    page: 'namespace',
    identity: ['name'],
    overview: namespaceOverview,
    hostDelete: true,
    // What the Namespace holds is the backend's to say (`./summary.ts`): the sections come from one read it answers and the page follows.
    useSections: useNamespaceSections,
  },
};
