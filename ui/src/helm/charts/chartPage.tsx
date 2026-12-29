import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useState } from 'react';

import type { ObjectsHook } from '../contribution';
import { useChoices } from '../fleet/choices';
import { installIn, releaseIn, reviewIn } from '../fleet/links';
import { pairsOf, choiceId } from '../fleet/newer';
import { useOffers } from '../fleet/sources';
import { useNow } from '../source';
import { copy, written } from '../useRelease';
import type { Params } from '../views/facts';

import { useMayAsk } from './allowed';
import { readyIn, useAnswer, useCharts } from './ask';
import { ChartView, type Origin } from './chart';
import { ClusterSheet } from './clusters';
import { useCompared } from './compared';
import { useInstalled, withInstalled } from './installs';
import { homesFor, releaseRow } from './origin';
import { allowChart } from './hub';
import { pressChart } from './pressed';
import { catalogTarget, contentsOf, plainContents, plainVersions, helmArguments, HUB, installTarget, isHub, isKept, markOf, isJudged, versionIn, publicArguments, versionsOf, type InstalledRelease } from './model';
import { tabIn } from './shows';

/** One chart of one source, in one version. */
export function Chart({ context, useObjects }: { readonly context: CustomPageContextV1; readonly useObjects: ObjectsHook }) {
  const { plugin, route: { params }, connections, setParams, openPage } = context, { source = '', name = '', mark } = params, of = useMemo(() => ({ source, name, ...(mark ? { mark } : {}) }), [source, name, mark]);
  const compared = useCompared(context), { id, where } = compared, { objectGlyph } = useObjects(context.plugin, id), { here = false } = where, charts = useCharts(plugin, compared), now = useNow(), [installing, install] = useState(false), ofHub = isHub(source), [allowed] = useMayAsk(plugin, charts, useMemo(() => [{ source, name }], [source, name]));
  const { answer: asked, again: listAgain } = useAnswer(plugin, charts, 'helm.charts.versions', useMemo(() => source && name && allowed ? of : undefined, [source, name, of, allowed]), versionsOf, plainVersions);
  // The releases can be read after the chart. Then only what is installed is told anew.
  const told = useInstalled(plugin, charts, asked?.state === 'ready' ? [{ key: source, pick: { source, name }, versions: asked.value, turn: asked.turn }] : [])[source];
  const listing = useMemo(() => asked?.state === 'ready' ? { ...asked, value: withInstalled(asked.value, asked.turn, told) } : asked, [asked, told]);
  const [taken, take] = useState<{ readonly of: object; readonly version: string }>();
  const versions = readyIn(listing), proposed = versions && versionIn(versions.items, taken?.of === of ? taken.version : undefined), version = params.version ?? proposed ?? '';
  if (versions && proposed && isJudged(versions.items) && (taken?.of !== of || taken.version !== proposed)) take({ of, version: proposed });
  const { answer: reading, again: readAgain, stop: stopReading } = useAnswer(plugin, charts, 'helm.charts.read', useMemo(() => version && allowed ? { ...of, version } : undefined, [of, version, allowed]), contentsOf, plainContents);
  const contents = readyIn(reading), digest = contents && (contents.manifestDigest ?? contents.digest);
  const rows = useMemo(() => id && versions ? versions.releases.map(release => releaseRow(id, name, release)) : [], [versions, id, name]), { chosenFor, choose } = useChoices(plugin, rows);
  // What is installed is read bit by bit. The sources are asked anew only for another version of the chart.
  const pairsKey = JSON.stringify(pairsOf(versions?.releases.map(({ version: installed, app }) => ({ chart: name, version: installed, app })) ?? [])), pairs = useMemo(() => JSON.parse(pairsKey) as ReturnType<typeof pairsOf>, [pairsKey]);
  const { sources } = useOffers(plugin, pairs.length ? pairs : undefined, undefined, here ? charts.subject : undefined);
  const origin = useMemo((): Origin => {
    if (ofHub) return { isChosen: () => false, standing: () => undefined, choose: () => Promise.resolve(undefined) };
    const own = { id: source, address: versions?.address ?? '', mark: versions?.mark ?? '' }, rowOf = (release: InstalledRelease) => releaseRow(id ?? '', name, release), homeFor = homesFor({ source, name }, versions, sources, chosenFor, id ?? '', true);
    return {
      isChosen: release => chosenFor(rowOf(release)) === choiceId(own),
      standing: release => { const home = homeFor(release); return home && (home.from?.source === source ? 'ours' : { word: home.why ?? `From ${home.from.label}` }); },
      choose: (release, on) => choose([rowOf(release)], on ? own : undefined),
    };
  }, [versions, sources, pairs, chosenFor, choose, id, source, name, ofHub]);
  // What the page leads to is of the address that it shows.
  const from = { ...of, mark: mark ?? markOf(source, versions?.mark) };
  // Each tab has parameters of its own. Only the chart and its version go with them all.
  const at = (next: Params) => { setParams(written({ ...of, version: params.version, cluster: params.cluster, ...next })); };
  return <><ChartView chart={{ ...of, ...where }} version={version} listing={allowed === undefined ? { state: 'reading' } : listing} reading={reading} now={now} tab={tabIn(params.tab)} params={params} plugin={plugin} charts={charts} cluster={compared.name} identity={compared.identity} objectGlyph={objectGlyph}
    load={allowed !== false ? undefined : () => { allowChart(source, name); }}
    act={{
      listAgain, readAgain, stopReading, at, origin,
      choose: next => { setParams(written({ ...params, version: next, from: undefined, file: undefined })); },
      change: next => { setParams(written({ ...params, ...next })); },
      openCatalog: more => { openPage?.(catalogTarget(where, { ...more, ...(more?.source && isHub(more.source) ? { source: HUB } : {}) })); },
      install: () => { pressChart({ source, name, version }); if (here) openPage?.(installTarget({ ...from, version, digest })); else install(true); },
      elsewhere: here ? () => { pressChart({ source, name, version }); install(true); } : undefined, release: id === undefined ? undefined : release => releaseIn(plugin, id, release),
      upgrade: id !== undefined && digest && !ofHub ? release => reviewIn(plugin, id, release, { source, mark: from.mark, name, version, digest }) : undefined,
      copyReference: () => copy(ofHub || isKept(source) ? publicArguments(versions?.address ?? '', { source, name, version }) : helmArguments({ source, name, version })),
    }} />
    {installing && <ClusterSheet title={`Install ${name}`} connections={connections} to={cluster => installIn(plugin, cluster, name, installTarget({ ...from, version, digest }).params)} close={() => { install(false); }} />}
  </>;
}
