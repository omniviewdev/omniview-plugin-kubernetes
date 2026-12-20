import { useMemo } from 'react';

import { ingressesSection, useIngresses } from '../../network/ingresses';
import { namespaceOf } from '../../network/namespace';
import { decodeServiceNetwork, SERVICE_NETWORK_ACTION } from '../../network/read';
import { endpointsSection, selectedPodsSection } from '../../network/sections';
import { mapRead, useNetworkRead } from '../../network/useNetworkRead';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

import { serviceDetail } from './detail';

// What a Service's Overview says of OTHER objects, from the backend and from the host's history, and how each follows them:
//   Endpoints and Selected Pods: the plugin's backend lists the Pods the Service's own selector finds and the EndpointSlices that name it, and answers counts and the first rows (`network/read.ts`). The page asks when it holds the Service, again when the Service changes
//     (a new selector), and again when the host's history of the connection says that something changed (a Pod made, deleted or relabelled, a replica that became ready), and on no other cause. Without the history it follows the Service only.
//   Ingresses: the history's neighbourhood of the Service, one step up the `routes to` edges the plugin declares from each Ingress backend, followed by the same signal (`network/ingresses.ts`). The host's Relationships section lists them too, under "Used by", but
//     its walk keeps outgoing edges before incoming ones, so a Service that selects many Pods can lose every Ingress there (see `network/ingresses.ts`).
// An ExternalName Service selects no Pod and has no endpoints: the page asks the backend nothing for it.

export function useServiceSections({ history, pluginID, record }: KindSectionsInput): readonly OverviewSection[] {
  const spec = useMemo(() => (record === undefined ? undefined : serviceDetail(record).spec), [record]);
  const external = spec?.type === 'ExternalName';
  const { read, retry } = useNetworkRead({ pluginID, record, action: SERVICE_NETWORK_ACTION, decode: decodeServiceNetwork, enabled: spec !== undefined && !external, history });
  const { state: ingresses, retry: retryIngresses } = useIngresses(history, record?.record.reference);
  return useMemo(() => {
    if (record === undefined) {
      return [];
    }

    const namespace = namespaceOf(record);
    const words = { namespace, subject: 'Service' };
    const routed = ingressesSection(ingresses, { title: 'Ingresses', relation: 'this Service', none: 'No Ingress routes to this Service', noneDetail: `No Ingress in ${namespace} names it as a backend.`, where: `in ${namespace}` }, retryIngresses);
    const network = external
      ? []
      : [endpointsSection(mapRead(read, (value) => value.endpoints), words, retry), selectedPodsSection('pods', 'Selected Pods', mapRead(read, (value) => value.pods), words, retry)];
    return routed === undefined ? network : [...network, routed];
  }, [record, external, read, retry, ingresses, retryIngresses]);
}
