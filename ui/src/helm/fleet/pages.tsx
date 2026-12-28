import { LoadingBody } from '@omniviewdev/kit';
import type { CustomPageContextV1, CustomPageV1, SetParamsOptionsV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import type { ObjectsHook } from '../contribution';
import { isEnvironment, useIdentities } from '../host';
import { useLayout } from '../pages';
import { ALL_RELEASES_PAGE, COMPARE_PAGE, UPDATES_PAGE, VERSIONS_PAGE } from '../releases';
import { written } from '../useRelease';
import type { Params } from '../views/facts';

import { placeIn } from './beside';
import { useChoices } from './choices';
import { useFleet } from './clusters';
import { Compare } from './compare';
import { useHealthCheck } from './health';
import { useHolds } from './holds';
import { homesIn, pairsOf, type Pair } from './newer';
import { AllReleases } from './releases';
import { fleetRows, type FleetRow } from './rows';
import { useComparison } from './sources';
import { Updates } from './updates';
import { Versions } from './versions';

type PageProps = { readonly context: CustomPageContextV1 };
function usePage({ plugin, connections, route: { params }, setParams, openPage }: CustomPageContextV1) {
  const fleet = useFleet(plugin, connections), { clusters, now } = fleet;
  const rows = useMemo(() => fleetRows(clusters, now), [clusters, now]);
  return { plugin, fleet, rows, params, openPage, setParams: (next: Params, options?: SetParamsOptionsV1) => { const all = written({ ...params, ...next }); if (options) setParams(all, options); else setParams(all); } };
}

/** The same charts are the same question, however often a cluster says something new. */
function usePairs(rows: readonly FleetRow[]): readonly Pair[] {
  const key = useMemo(() => JSON.stringify(pairsOf(rows)), [rows]);
  return useMemo(() => JSON.parse(key) as readonly Pair[], [key]);
}
/** What the sources of this machine have of the charts in these rows. */
function useSourcesOf(plugin: string, rows: readonly FleetRow[]) {
  const choices = useChoices(plugin, rows), comparison = useComparison(plugin, usePairs(rows));
  return { choices, comparison };
}

function AllReleasesPage({ context }: PageProps) {
  const page = usePage(context), { waiting, layout } = useLayout(context, `page:${ALL_RELEASES_PAGE}`);
  return <>{page.fleet.readers}{!waiting && <AllReleases {...page} layout={layout} />}</>;
}
function VersionsPage({ context }: PageProps) {
  const page = usePage(context), { plugin, rows, fleet: { clusters } } = page, { choices: { chosenFor }, comparison: { sources } } = useSourcesOf(plugin, rows);
  const holds = useHolds(plugin, clusters), health = useHealthCheck(plugin, clusters, page.params.by === 'apps'), known = useIdentities(plugin)?.known;
  // What is held is not marked as behind, so nothing is until that is known.
  const homes = useMemo(() => holds.waiting ? () => [] : homesIn(sources, chosenFor), [holds.waiting, sources, chosenFor]);
  const places = useMemo(() => new Map([...known ?? []].flatMap(([id, { environment }]) => isEnvironment(environment) ? [[id, environment] as const] : [])), [known]);
  return <>{page.fleet.readers}{health.readers}<Versions {...page} homes={homes} holds={holds} health={health} places={places} /></>;
}
function UpdatesPage({ context }: PageProps) {
  const page = usePage(context), { waiting, layout } = useLayout(context, `page:${UPDATES_PAGE}`);
  const sources = useSourcesOf(page.plugin, page.rows), holds = useHolds(page.plugin, page.fleet.clusters);
  return <>{page.fleet.readers}{!waiting && holds.waiting && <LoadingBody label="Chart updates" columns={2} />}{!waiting && !holds.waiting && <Updates {...page} {...sources} holds={holds} layout={layout} />}</>;
}

function ComparePage({ context, useObjects }: PageProps & { readonly useObjects: ObjectsHook }) {
  const page = usePage(context), { plugin, params, fleet: { clusters } } = page, key = JSON.stringify([placeIn(params, 'one'), placeIn(params, 'other')]);
  // Only the two releases are asked how they are, and not all of two clusters.
  const two = useMemo(() => (JSON.parse(key) as readonly (ReturnType<typeof placeIn> | null)[]).flatMap((place, _, all) => {
    const cluster = place && clusters.find(({ id }) => id === place.cluster);
    const of = (field: 'namespace' | 'name') => [...new Set(all.flatMap(other => other && other.cluster === place?.cluster ? [other[field]] : []))].join(', ');
    return cluster ? [{ ...cluster, only: of('namespace'), names: of('name') }] : [];
  }).filter((cluster, at, all) => all.findIndex(({ id }) => id === cluster.id) === at), [clusters, key]);
  const health = useHealthCheck(plugin, two, true), { objectGlyph } = useObjects(plugin, undefined);
  return <>{page.fleet.readers}{health.readers}<Compare {...page} health={health} objectGlyph={objectGlyph} /></>;
}

/** The pages of all clusters by their ids. They are read in no connection, so that no cluster is chosen for the person and none is connected. */
export const fleetPages = (useObjects: ObjectsHook) => ({
  [ALL_RELEASES_PAGE]: { kind: 'custom', scope: 'plugin', title: 'All Helm releases', icon: 'package', layout: 'pane', Body: AllReleasesPage },
  [VERSIONS_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Chart versions', icon: 'list-ordered', layout: 'pane', Body: VersionsPage },
  [COMPARE_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Compare releases', icon: 'git-compare', layout: 'pane', Body: ({ context }: PageProps) => <ComparePage context={context} useObjects={useObjects} />,
    // Two tabs of it are told apart by their pair, which the page keeps in its address.
    definition: { kind: 'Comparison', tile: { icon: 'git-compare', tone: 'blue' }, identity: { name: 'pair' }, list: { page: ALL_RELEASES_PAGE, label: 'All Helm releases' } } },
  [UPDATES_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Chart updates', icon: 'arrow-up', layout: 'pane', Body: UpdatesPage },
}) as const satisfies Readonly<Record<string, CustomPageV1>>;
