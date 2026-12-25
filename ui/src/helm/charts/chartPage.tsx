import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { useCarried } from '../connected';
import { useChoices } from '../fleet/choices';
import { choiceId, homeAt, pairKey, taggedOffer } from '../fleet/newer';
import { useOffers } from '../fleet/sources';
import { useRecordOpen } from '../host';
import { UPGRADE_PAGE } from '../releases';
import { useNow } from '../source';
import { copy, written } from '../useRelease';
import type { Params } from '../views/facts';

import { readyIn, useAnswer, useCharts } from './ask';
import { ChartView, type Origin } from './chart';
import { CHARTS_PAGE, contentsOf, helmArguments, installTarget, markOf, newestIn, sourceLabel, versionsOf, type InstalledRelease } from './model';
import { tabIn } from './shows';

/** One chart of one source, in one version. */
export function Chart({ context }: { readonly context: CustomPageContextV1 }) {
  useRecordOpen(context);
  const { plugin, route: { params }, setParams, openPage } = context, { source = '', name = '', mark } = params, of = useMemo(() => ({ source, name, ...(mark ? { mark } : {}) }), [source, name, mark]);
  const { id, missing } = useCarried(context), charts = useCharts(plugin, id), now = useNow();
  const { answer: listing, again: listAgain } = useAnswer(plugin, charts, 'helm.charts.versions', useMemo(() => source && name ? of : undefined, [source, name, of]), versionsOf);
  const versions = readyIn(listing), version = params.version ?? (versions && newestIn(versions.items)) ?? '';
  const { answer: reading, again: readAgain, stop: stopReading } = useAnswer(plugin, charts, 'helm.charts.read', useMemo(() => version ? { ...of, version } : undefined, [of, version]), contentsOf);
  const contents = readyIn(reading), digest = contents && (contents.manifestDigest ?? contents.digest);
  const { chosenFor, choose } = useChoices(plugin), pairs = useMemo(() => versions?.releases.map(({ version: installed, app }) => ({ name, version: installed, app })) ?? [], [versions, name]);
  const { sources } = useOffers(plugin, pairs.length ? charts.subject : undefined, pairs);
  const origin = useMemo((): Origin => {
    const own = { id: source, address: versions?.address ?? '', mark: versions?.mark ?? '' }, rowOf = ({ namespace, name: release }: InstalledRelease) => ({ cluster: id ?? '', namespace, name: release, chart: name });
    // A chart can be opened from a registry that is no source. What it has is what this page read.
    const all = sources && (sources.some(item => item.id === source) ? sources : [...sources, { ...own, label: sourceLabel(source), state: 'registry' as const, offers: new Map(pairs.map(pair => [pairKey(pair), taggedOffer(source, versions?.items.some(item => item.version === pair.version) === true)])) }]);
    const homeFor = (release: InstalledRelease) => all && homeAt({ name, version: release.version, app: release.app }, all, chosenFor(rowOf(release)), source);
    return {
      isChosen: release => chosenFor(rowOf(release)) === choiceId(own),
      standing: release => { const home = homeFor(release); return home && (home.from?.source === source ? 'ours' : { word: home.why ?? `From ${home.from.label}` }); },
      choose: (release, on) => choose([rowOf(release)], on ? own : undefined),
    };
  }, [versions, sources, pairs, chosenFor, choose, id, source, name]);
  // What the page leads to is of the address that it shows.
  const from = { ...of, mark: mark ?? markOf(source, versions?.mark) };
  if (missing && !versions && !contents) return missing;
  // Each tab has parameters of its own. Only the chart and its version go with them all.
  const at = (next: Params) => { setParams(written({ ...of, version: params.version, ...next })); };
  return <ChartView chart={of} version={version} listing={listing} reading={reading} now={now} tab={tabIn(params.tab)} params={params} plugin={plugin} charts={charts}
    act={{
      listAgain, readAgain, stopReading, at, origin,
      choose: next => { setParams(written({ ...params, version: next, from: undefined, file: undefined })); },
      change: next => { setParams(written({ ...params, ...next })); },
      openCatalog: more => { openPage?.({ page: CHARTS_PAGE, params: written(more ?? {}) }); },
      install: openPage && (() => { openPage(installTarget({ ...from, version, digest })); }),
      upgrade: openPage && digest ? release => { openPage({ page: UPGRADE_PAGE, params: { namespace: release.namespace, name: release.name, source, ...(from.mark ? { mark: from.mark } : {}), chart: name, version, digest } }); } : undefined,
      copyReference: () => copy(helmArguments({ source, name, version })),
    }} />;
}
