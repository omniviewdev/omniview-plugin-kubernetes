import { useMemo } from 'react';

import { namespaceOf } from '../../network/namespace';
import { selectedPodsSection } from '../../network/sections';
import { useSelectedPods } from '../../network/selectedPods';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

// What a NetworkPolicy's Overview says of OTHER objects: the Pods its pod selector finds in its namespace, from the page's own `neighbourhood` binding one step down the `selects` relationship the plugin declares for a policy (an empty selector selects every Pod of the
// namespace, as the cluster says it). The host follows it: a Pod made, deleted, relabelled or that became ready is a new answer, and a window the host does not follow says so in the list. The plugin's backend reads no list of Pods for it.

export function usePolicySections({ pluginID, record, onRefresh }: KindSectionsInput): readonly OverviewSection[] {
  const { read, retry } = useSelectedPods(pluginID, record, true, onRefresh);
  return useMemo(
    () => (record === undefined ? [] : [selectedPodsSection('pods', 'Selected Pods', read, { namespace: namespaceOf(record), subject: 'policy' }, retry)]),
    [record, read, retry],
  );
}
