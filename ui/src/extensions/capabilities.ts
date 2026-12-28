import { clusterCapabilityNames } from '@omniviewdev/kubernetes-extension-points';
import { useConnectionMetadata } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { readFact, type MetadataRead } from '../overview/facts';

// What the plugin knows of a CONNECTION that its connection points publish, as `clusterCapabilities`, and that the Used by cards read: the notable API groups it has installed, whether or not they answer now (`kubernetes.capabilities`,
// `pkg/plugin/resource/connection_metadata.go`). It arrives on its own schedule: a connection's facts are read after the connection starts, may be stale after it stops, and may not be readable at all. So it has the host's three states and never
// more: KNOWN (a list: the groups the cluster serves, which is `[]` when it serves none of the notable ones), or NOT KNOWN (no list: the facts are on their way, are the last ones read and not known to still hold, or cannot be read), which the
// points leave out, so that no condition on it can match. Never `[]` made up from not knowing.

/** The key the backend publishes the fact under. Its value is the short names, sorted and separated by a comma (`argo,cert-manager,istio,metrics`), and the fact is absent when the cluster serves none of them. */
export const CAPABILITIES_KEY = 'kubernetes.capabilities';

/** A list the host takes whole (`MAX_LIST_ITEMS` and `MAX_LIST_ITEM` of the runtime's wire contract). */
const MAX_ITEMS = 64;
const MAX_ITEM = 256;

/** The groups a value of the fact names: the short names it lists, when the host takes them whole (`MAX_LIST_ITEMS` and `MAX_LIST_ITEM`); nothing for a value that is not text. */
export function capabilityNames(value: unknown): readonly string[] | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const names = value
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return names.length <= MAX_ITEMS && names.every((name) => name.length <= MAX_ITEM) ? names : undefined;
}

/** The names of `clusterCapabilityNames` that a list holds, in the order of that list (which is sorted) and each once: the vocabulary the connection points publish, so a name the contract does not list is dropped. */
export function documentedCapabilities(names: readonly string[]): readonly string[] {
  return clusterCapabilityNames.filter((name) => names.includes(name));
}

/** The groups the connection serves, or undefined when that is not known. Only a CURRENT observation of an active, watched connection says anything: the last value of a stale one is not known to still hold. */
export function capabilitiesFrom(read: MetadataRead): readonly string[] | undefined {
  const fact = readFact(read, CAPABILITIES_KEY);
  switch (fact.state) {
    case 'current':
      return capabilityNames(fact.value);
    // The backend leaves the fact out when the cluster serves none of the notable groups. That is only so once its facts are watched: before then an absent fact is one that has not arrived.
    case 'absent':
      return read.snapshot?.active === true && read.transportAvailable ? [] : undefined;
    case 'stale':
    case 'loading':
    case 'unreadable':
      return undefined;
  }
}

/** What the connection serves, as `capabilitiesFrom` says it, read through the runtime's metadata hook (which subscribes and fetches and never connects). Nothing is read while `enabled` is false. */
export function useCapabilities(
  plugin: string,
  connection: string | undefined,
  enabled: boolean,
): readonly string[] | undefined {
  const { snapshot, transportAvailable, supported, isLoading, error } = useConnectionMetadata({
    pluginID: plugin,
    connectionID: connection,
    enabled,
  });
  // The same array until the observation changes.
  return useMemo(
    () => capabilitiesFrom({ snapshot, transportAvailable, supported, isLoading, error }),
    [snapshot, transportAvailable, supported, isLoading, error],
  );
}
