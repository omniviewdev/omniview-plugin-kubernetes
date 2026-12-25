import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { useRecordOpen } from '../host';
import { useNow } from '../source';
import { copy, usePageConnection, written } from '../useRelease';
import type { Params } from '../views/facts';

import { readyIn, useAnswer, useCharts } from './ask';
import { ChartView } from './chart';
import { CHARTS_PAGE, contentsOf, helmArguments, installTarget, newestIn, versionsOf } from './model';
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
  // Each tab has parameters of its own. Only the chart and its version go with them all.
  const at = (next: Params) => { setParams(written({ source, name, version: params.version, ...next })); };
  return <ChartView chart={{ source, name }} version={version} listing={listing} reading={reading} now={now} tab={tabIn(params.tab)} params={params} plugin={plugin} charts={charts}
    act={{
      listAgain, readAgain, at,
      choose: next => { setParams(written({ ...params, version: next, from: undefined, file: undefined })); },
      change: next => { setParams(written({ ...params, ...next })); },
      openCatalog: more => { openPage?.({ page: CHARTS_PAGE, params: written(more ?? {}) }); },
      install: openPage && (() => { openPage(installTarget({ source, name, version, digest })); }),
      copyReference: () => copy(helmArguments({ source, name, version })),
    }} />;
}
