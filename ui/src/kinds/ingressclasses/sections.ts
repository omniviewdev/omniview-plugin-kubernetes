import { useMemo } from 'react';

import { ingressesSection, useIngresses } from '../../network/ingresses';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

// What an IngressClass's Overview says of OTHER objects: the Ingresses that name it, from the host's history of the connection (`network/ingresses.ts`: the neighbourhood of the class, one step up the `uses` edges the plugin declares from `spec.ingressClassName`),
// read when the page holds the class and again when the host says that the history changed. Without the history, or where the host does not follow Ingresses, the section is a row that says it cannot tell, or is not drawn.

export function useIngressClassSections({ history, record }: KindSectionsInput): readonly OverviewSection[] {
  const { state, retry } = useIngresses(history, record?.record.reference);
  return useMemo(() => {
    const section = record === undefined ? undefined : ingressesSection(state, { title: 'Used by', relation: 'this class', none: 'No Ingress uses this class', noneDetail: 'No Ingress in the connection names it.', where: 'in the connection' }, false, retry);
    return section === undefined ? [] : [section];
  }, [record, state, retry]);
}
