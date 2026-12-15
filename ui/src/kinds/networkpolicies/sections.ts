import { useMemo } from 'react';

import { namespaceOf } from '../../network/namespace';
import { decodePolicyPods, POLICY_PODS_ACTION } from '../../network/read';
import { selectedPodsSection } from '../../network/sections';
import { mapRead, useNetworkRead } from '../../network/useNetworkRead';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

// What a NetworkPolicy's Overview says of OTHER objects: the Pods its pod selector finds in its namespace, listed by the plugin's backend (`network/read.ts`; a selector is not a reference, so the history cannot say it). The page asks when it holds the policy, again
// when the policy changes (a new selector), and again when the host's history of the connection says that something changed (a Pod made, deleted or relabelled), and on no other cause.

export function usePolicySections({ history, pluginID, record }: KindSectionsInput): readonly OverviewSection[] {
  const { read, retry } = useNetworkRead({ pluginID, record, action: POLICY_PODS_ACTION, decode: decodePolicyPods, enabled: record !== undefined, history });
  return useMemo(
    () => (record === undefined ? [] : [selectedPodsSection('pods', 'Selected Pods', mapRead(read, (value) => value.pods), { namespace: namespaceOf(record), subject: 'policy' }, retry)]),
    [record, read, retry],
  );
}
