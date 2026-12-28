import { useMemo } from 'react';

import { namespaceOf } from '../../network/namespace';
import { selectedPodsSection } from '../../network/sections';
import { useSelectedPods } from '../../network/selectedPods';
import type { KindSections, KindSectionsInput } from '../definition';

// What a NetworkPolicy's Overview says of OTHER objects: the Pods its pod selector finds in its namespace, from the page's own `neighbourhood` binding one step down the `selects` relationship the plugin declares for a policy (an empty selector selects every Pod of the
// namespace, as the cluster says it). It is a snapshot the host does not follow: the card reads it again on the page's Refresh, when the policy's own revision changes, and on Retry. The plugin's backend reads no list of Pods for it.

export function usePolicySections({ pluginID, record, onRefresh, resolve }: KindSectionsInput): KindSections {
  const { read, retry } = useSelectedPods(pluginID, record, true, onRefresh);
  const sections = useMemo(
    () => (record === undefined ? [] : [selectedPodsSection('pods', 'Selected Pods', read, { namespace: namespaceOf(record), subject: 'policy' }, retry, resolve)]),
    [record, read, retry, resolve],
  );
  return { sections };
}
