import { homeAt, pairKey, taggedOffer, type ChosenFor, type Home, type Source } from '../fleet/newer';

import { sourceLabel, type ChartRef, type ChartVersions, type InstalledRelease } from './model';

/** A release of a chart of this name, as a row of the lists. */
export const releaseRow = (cluster: string, chart: string, { namespace, name, version, app, revision, firstDeployed, origin }: InstalledRelease) => ({ cluster, namespace, name, chart, version, app, revision, firstDeployed, origin });
/** From which source each release is, for a page about a chart of `source`. `here`: a person looks at that chart alone, and a tag of its registry is enough then. The answer is undefined until every source answered. */
export function homesFor({ source, name }: Pick<ChartRef, 'source' | 'name'>, versions: ChartVersions | undefined, sources: readonly Source[] | undefined, chosenFor: ChosenFor, cluster: string, here: boolean): (release: InstalledRelease) => Home | undefined {
  // A chart can be opened from a registry that is no source. What it has is what this page read.
  const all = sources && (sources.some(item => item.id === source) ? sources : [...sources, { id: source, address: versions?.address ?? '', mark: versions?.mark ?? '', label: sourceLabel(source), state: 'registry' as const,
    offers: new Map((versions?.releases ?? []).map(({ version, app }) => [pairKey({ name, version, app }), taggedOffer(source, versions?.items.some(item => item.version === version) === true)])) }]);
  return release => all && homeAt({ name, version: release.version, app: release.app }, all, chosenFor(releaseRow(cluster, name, release)), here ? source : '');
}
