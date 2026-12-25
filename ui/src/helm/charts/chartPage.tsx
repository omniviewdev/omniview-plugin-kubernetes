import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { useChoices } from '../fleet/choices';
import { choiceId } from '../fleet/newer';
import { useRecordOpen } from '../host';
import { UPGRADE_PAGE } from '../releases';
import { useNow } from '../source';
import { copy, usePageConnection, written } from '../useRelease';
import type { Params } from '../views/facts';

import { readyIn, useAnswer, useCharts } from './ask';
import { ChartView, type Origin } from './chart';
import { CHARTS_PAGE, contentsOf, helmArguments, installTarget, newestIn, versionsOf, type InstalledRelease } from './model';
import { tabIn } from './shows';

/** One chart of one source, in one version. */
export function Chart({ context }: { readonly context: CustomPageContextV1 }) {
  useRecordOpen(context);
  const { plugin, route: { params }, setParams, openPage } = context, { source = '', name = '' } = params;
  const { id } = usePageConnection(context), charts = useCharts(plugin, id), now = useNow();
  const { answer: listing, again: listAgain } = useAnswer(plugin, charts, 'helm.charts.versions', useMemo(() => source && name ? { source, name } : undefined, [source, name]), versionsOf);
  const versions = readyIn(listing), version = params.version ?? (versions && newestIn(versions.items)) ?? '';
  const { answer: reading, again: readAgain } = useAnswer(plugin, charts, 'helm.charts.read', useMemo(() => version ? { source, name, version } : undefined, [source, name, version]), contentsOf);
  const contents = readyIn(reading), digest = contents && (contents.manifestDigest ?? contents.digest);
  const { chosenFor, choose } = useChoices(plugin), address = versions?.address ?? '';
  const origin = useMemo((): Origin => {
    const here = choiceId({ id: source, address }), rowOf = ({ namespace, name: release }: InstalledRelease) => ({ cluster: id ?? '', namespace, name: release, chart: name });
    return {
      isChosen: release => chosenFor(rowOf(release)) === here,
      isOurs: release => { const chosen = chosenFor(rowOf(release)); return chosen === undefined ? release.listed : chosen === here; },
      choose: (release, on) => choose([rowOf(release)], on ? { id: source, address } : undefined),
    };
  }, [chosenFor, choose, id, source, address, name]);
  // Each tab has parameters of its own. Only the chart and its version go with them all.
  const at = (next: Params) => { setParams(written({ source, name, version: params.version, ...next })); };
  return <ChartView chart={{ source, name }} version={version} listing={listing} reading={reading} now={now} tab={tabIn(params.tab)} params={params} plugin={plugin} charts={charts}
    act={{
      listAgain, readAgain, at, origin,
      choose: next => { setParams(written({ ...params, version: next, from: undefined, file: undefined })); },
      change: next => { setParams(written({ ...params, ...next })); },
      openCatalog: more => { openPage?.({ page: CHARTS_PAGE, params: written(more ?? {}) }); },
      install: openPage && (() => { openPage(installTarget({ source, name, version, digest })); }),
      upgrade: openPage && digest ? release => { openPage({ page: UPGRADE_PAGE, params: { namespace: release.namespace, name: release.name, source, chart: name, version, digest } }); } : undefined,
      copyReference: () => copy(helmArguments({ source, name, version })),
    }} />;
}
