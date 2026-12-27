import { useCallback, useMemo, useState } from 'react';

import { useCharts } from '../charts/ask';
import { useClusterIdentity, useServerVersion } from '../host';
import type { Newer } from '../views/facts';

import { useChoices } from './choices';
import { useHolds, type HeldIn } from './holds';
import { newerIn, pairKey, pairsOf, sourceIn } from './newer';
import type { FleetRow } from './rows';
import { useOffers } from './sources';

type Release = Pick<FleetRow, 'namespace' | 'name' | 'chart' | 'version' | 'app' | 'revision' | 'status' | 'firstDeployed' | 'origin'>;
const nowhere: readonly HeldIn[] = [], none: readonly Release[] = [];
/** What a person holds of the releases of one connection. `isFree`: it is known that nobody holds it. `holdLine`: what the page of a release says of it. `deployed`: the newest revision that is deployed of the release on the page, read now. It ends a hold that a later upgrade ended while no page saw it, also when a failed one stands over it since. */
export function useOwnHolds(plugin: string, connection: string | undefined, deployed: readonly Release[] = none) {
  const who = useClusterIdentity(plugin, connection), identity = 'id' in who ? who.id : undefined, identified = who.state === 'loading' ? undefined : who.state === 'current';
  const { holdOf, heldAt, heldSomewhere, waiting, fault } = useHolds(plugin, useMemo(() => deployed.length ? [{ identity, identified, old: false, rows: deployed }] : nowhere, [identity, identified, deployed]));
  // Without the holds, or without knowing which cluster this is, one that is held looks like any other.
  const unknown = useCallback((release: Release) => fault ? 'Holds not read' : (identity === undefined && heldSomewhere(release) ? 'Hold not known' : undefined), [fault, identity, heldSomewhere]);
  return {
    isFree: useCallback((release: Release) => !waiting && !unknown(release) && holdOf({ ...release, identity, identified }) === undefined, [waiting, unknown, holdOf, identity, identified]),
    holdLine: useCallback((release: Release) => { const at = heldAt({ ...release, identity, identified }); return at ? `Held at ${at}` : waiting || identified === undefined ? undefined : unknown(release); }, [waiting, unknown, heldAt, identity, identified]),
  };
}
/** The newer charts of the releases of one connection, as the indexes on this machine have them. One question for all of them, to the plugin alone: no source and no cluster is asked. Nothing newer is told of one that a person holds, or while that is not known. */
export function useNewer(plugin: string, connection: string | undefined, releases: readonly Release[]) {
  const { chosenFor } = useChoices(plugin, useMemo(() => connection ? releases.map(release => ({ ...release, cluster: connection })) : [], [releases, connection])), kube = useServerVersion(plugin, connection), { isFree } = useOwnHolds(plugin, connection);
  // A list gives other rows each time that a Pod changes. What is asked is the same for as long as the charts are.
  const found = useMemo(() => { const pairs = pairsOf(releases.map(release => ({ ...release, kube }))); return { pairs, key: pairs.map(pairKey).join('\n') }; }, [releases, kube]);
  const [{ pairs, key }, keep] = useState(found);
  if (key !== found.key) keep(found);
  // A page of one connection may ask the plugin only by way of that one. The answer comes from the files of this machine all the same.
  const { subject } = useCharts(plugin, { id: connection, pending: false });
  const { sources } = useOffers(plugin, connection && kube && pairs.length && subject ? pairs : undefined, undefined, subject);
  const newer = useMemo(() => sources && newerIn(sources), [sources]);
  return {
    newerOf: useCallback((release: Release): Newer | undefined => newer && connection && kube && isFree(release) ? newer({ ...release, kube }, chosenFor({ ...release, cluster: connection })) : undefined, [newer, connection, kube, chosenFor, isFree]),
    // Where a release is from is no question of a hold, or of something newer.
    sourceOf: useCallback((release: Release) => sources && connection ? sourceIn({ ...release, kube }, sources, chosenFor({ ...release, cluster: connection })) : undefined, [sources, connection, kube, chosenFor]),
  };
}
