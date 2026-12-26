import { useCallback, useMemo, useState } from 'react';

import { useCharts } from '../charts/ask';
import { useServerVersion } from '../host';
import type { Newer } from '../views/facts';

import { useChoices } from './choices';
import { newerIn, pairKey, pairsOf } from './newer';
import type { FleetRow } from './rows';
import { useOffers } from './sources';

type Release = Pick<FleetRow, 'namespace' | 'name' | 'chart' | 'version' | 'app'>;
/** The newer charts of the releases of one connection, as the indexes on this machine have them. One question for all of them, to the plugin alone: no source and no cluster is asked. */
export function useNewer(plugin: string, connection: string | undefined, releases: readonly Release[]): (release: Release) => Newer | undefined {
  const { chosenFor } = useChoices(plugin), kube = useServerVersion(plugin, connection);
  // A list gives other rows each time that a Pod changes. What is asked is the same for as long as the charts are.
  const found = useMemo(() => { const pairs = pairsOf(releases.map(release => ({ ...release, kube }))); return { pairs, key: pairs.map(pairKey).join('\n') }; }, [releases, kube]);
  const [{ pairs, key }, keep] = useState(found);
  if (key !== found.key) keep(found);
  // A page of one connection may ask the plugin only by way of that one. The answer comes from the files of this machine all the same.
  const { subject } = useCharts(plugin, { id: connection, pending: false });
  const { sources } = useOffers(plugin, connection && kube && pairs.length && subject ? pairs : undefined, undefined, subject);
  const newer = useMemo(() => sources && newerIn(sources), [sources]);
  return useCallback(release => newer && connection && kube ? newer({ ...release, kube }, chosenFor({ ...release, cluster: connection })) : undefined, [newer, connection, kube, chosenFor]);
}
