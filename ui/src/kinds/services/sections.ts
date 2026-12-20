import { useMemo } from 'react';

import { namespaceOf } from '../../network/namespace';
import { decodeServiceNetwork, SERVICE_NETWORK_ACTION } from '../../network/read';
import { endpointsSection, selectedPodsSection } from '../../network/sections';
import { mapRead, useNetworkRead } from '../../network/useNetworkRead';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

import { serviceDetail } from './detail';

// What a Service's Overview says of OTHER objects, from the backend, and how it follows them:
//   Endpoints and Selected Pods: the plugin's backend lists the Pods the Service's own selector finds and the EndpointSlices that name it, and answers counts and the first rows (`network/read.ts`). The page asks when it holds the Service, again when the Service changes
//     (a new selector), and again when the host's history of the connection says that something changed (a Pod made, deleted or relabelled, a replica that became ready), and on no other cause. Without the history it follows the Service only.
// The Ingresses that route to the Service are not drawn here: the host's Relationships section lists them under "Used by", read from the `routes to` edges the plugin declares from each Ingress backend (`resourcers/relationships.go`).
// An ExternalName Service selects no Pod and has no endpoints: the page asks the backend nothing for it.

export function useServiceSections({ history, pluginID, record }: KindSectionsInput): readonly OverviewSection[] {
  const spec = useMemo(() => (record === undefined ? undefined : serviceDetail(record).spec), [record]);
  const external = spec?.type === 'ExternalName';
  const { read, retry } = useNetworkRead({ pluginID, record, action: SERVICE_NETWORK_ACTION, decode: decodeServiceNetwork, enabled: spec !== undefined && !external, history });
  return useMemo(() => {
    if (record === undefined || external) {
      return [];
    }

    const words = { namespace: namespaceOf(record), subject: 'Service' };
    return [endpointsSection(mapRead(read, (value) => value.endpoints), words, retry), selectedPodsSection('pods', 'Selected Pods', mapRead(read, (value) => value.pods), words, retry)];
  }, [record, external, read, retry]);
}
