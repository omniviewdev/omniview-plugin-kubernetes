import { useMemo } from 'react';

import { ingressesSection, useIngresses } from '../../network/ingresses';
import { namespaceOf } from '../../network/namespace';
import { decodeServiceEndpoints, SERVICE_ENDPOINTS_ACTION } from '../../network/read';
import { endpointsSection, selectedPodsSection } from '../../network/sections';
import { useSelectedPods } from '../../network/selectedPods';
import { mapRead, useNetworkRead } from '../../network/useNetworkRead';
import type { KindSections, KindSectionsInput } from '../definition';

import { serviceDetail } from './detail';

// What a Service's Overview says of OTHER objects, from the backend and from the host's history, and how each follows them:
//   Selected Pods: the page's own `neighbourhood` binding, one step down the `selects` relationship of the Service, with the Pods' phase and readiness (`network/selectedPods.ts`). It is a snapshot: the host does not follow it, and the card reads it again on the page's
//     Refresh, when the Service's own revision changes, and on Retry.
//   Endpoints: the plugin's backend lists the EndpointSlices that name the Service and answers counts (`network/read.ts`): the conditions of an endpoint are inside a slice, and no relationship says them. The page asks when it holds the Service, again when the Service changes,
//     and again when the host's history of the connection says that something changed (a Pod made, deleted or relabelled, a replica that became ready), and on no other cause. Without the history it follows the Service only.
//   Ingresses: the history's neighbourhood of the Service, one step up the `routes to` edges the plugin declares from each Ingress backend, followed by the same signal (`network/ingresses.ts`). The host's Relationships section lists them too, under "Used by", but
//     its walk keeps outgoing edges before incoming ones, so a Service that selects many Pods can lose every Ingress there (see `network/ingresses.ts`).
// An ExternalName Service selects no Pod and has no endpoints: the page asks nothing for it. A Service with no selector selects no Pod, and is never every Pod.

export function useServiceSections({ history, pluginID, record, onRefresh, resolve }: KindSectionsInput): KindSections {
  const spec = useMemo(() => (record === undefined ? undefined : serviceDetail(record).spec), [record]);
  const external = spec?.type === 'ExternalName';
  const { read, retry } = useNetworkRead({ pluginID, record, action: SERVICE_ENDPOINTS_ACTION, decode: decodeServiceEndpoints, enabled: spec !== undefined && !external, history });
  const { read: podsRead, retry: retryPods } = useSelectedPods(pluginID, record, spec?.selector !== undefined && !external, onRefresh);
  const { state: ingresses, retry: retryIngresses } = useIngresses(history, record?.record.reference);
  const sections = useMemo(() => {
    if (record === undefined) {
      return [];
    }

    const namespace = namespaceOf(record);
    const words = { namespace, subject: 'Service' };
    const routed = ingressesSection(ingresses, { title: 'Ingresses', relation: 'this Service', none: 'No Ingress routes to this Service', noneDetail: `No Ingress in ${namespace} names it as a backend.`, where: `in ${namespace}` }, retryIngresses, resolve);
    const network = external
      ? []
      : [endpointsSection(mapRead(read, (value) => value.endpoints), words, retry), selectedPodsSection('pods', 'Selected Pods', podsRead, words, retryPods, resolve)];
    return routed === undefined ? network : [...network, routed];
  }, [record, external, read, retry, podsRead, retryPods, ingresses, retryIngresses, resolve]);
  return { sections };
}
