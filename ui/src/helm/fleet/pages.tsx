import type { CustomPageContextV1, CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { useLayout } from '../pages';
import { ALL_RELEASES_PAGE, UPDATES_PAGE, VERSIONS_PAGE } from '../releases';
import { written } from '../useRelease';
import type { Params } from '../views/facts';

import { useChoices } from './choices';
import { useFleet } from './clusters';
import { homesIn, pairsOf, type Pair } from './newer';
import { AllReleases } from './releases';
import { fleetRows, type FleetRow } from './rows';
import { useComparison } from './sources';
import { Updates } from './updates';
import { Versions } from './versions';

type PageProps = { readonly context: CustomPageContextV1 };
function usePage({ plugin, connections, route: { params }, setParams }: CustomPageContextV1) {
  const fleet = useFleet(plugin, connections), { clusters, now } = fleet;
  const rows = useMemo(() => fleetRows(clusters, now), [clusters, now]);
  return { plugin, fleet, rows, params, setParams: (next: Params) => { setParams(written({ ...params, ...next })); } };
}

/** The same charts are the same question, however often a cluster says something new. */
function usePairs(rows: readonly FleetRow[]): readonly Pair[] {
  const key = useMemo(() => JSON.stringify(pairsOf(rows)), [rows]);
  return useMemo(() => JSON.parse(key) as readonly Pair[], [key]);
}
/** What the sources of this machine have of the charts in these rows. */
function useSourcesOf(plugin: string, rows: readonly FleetRow[]) {
  const choices = useChoices(plugin), comparison = useComparison(plugin, usePairs(rows));
  return { choices, comparison };
}

function AllReleasesPage({ context }: PageProps) {
  const page = usePage(context), { waiting, layout } = useLayout(context, `page:${ALL_RELEASES_PAGE}`);
  return <>{page.fleet.readers}{!waiting && <AllReleases {...page} layout={layout} />}</>;
}
function VersionsPage({ context }: PageProps) {
  const page = usePage(context), { choices: { chosenFor }, comparison: { sources } } = useSourcesOf(page.plugin, page.rows);
  const homes = useMemo(() => homesIn(sources, chosenFor), [sources, chosenFor]);
  return <>{page.fleet.readers}<Versions {...page} homes={homes} /></>;
}
function UpdatesPage({ context }: PageProps) {
  const page = usePage(context), { waiting, layout } = useLayout(context, `page:${UPDATES_PAGE}`);
  const sources = useSourcesOf(page.plugin, page.rows);
  return <>{page.fleet.readers}{!waiting && <Updates {...page} {...sources} layout={layout} />}</>;
}

/** The pages of all clusters by their ids. They are read in no connection, so that no cluster is chosen for the person and none is connected. */
export const fleetPages = {
  [ALL_RELEASES_PAGE]: { kind: 'custom', scope: 'plugin', title: 'All Helm releases', icon: 'package', layout: 'pane', Body: AllReleasesPage },
  [VERSIONS_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Chart versions', icon: 'list-ordered', layout: 'pane', Body: VersionsPage },
  [UPDATES_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Chart updates', icon: 'arrow-up', layout: 'pane', Body: UpdatesPage },
} as const satisfies Readonly<Record<string, CustomPageV1>>;
