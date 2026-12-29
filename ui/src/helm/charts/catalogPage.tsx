import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useServerVersion } from '../host';
import { ALL_RELEASES_PAGE, RELEASES_PAGE } from '../releases';
import { useNow } from '../source';
import { written } from '../useRelease';
import { SOURCES_PAGE } from '../sources/facts';
import type { Params } from '../views/facts';

import { useCatalog, useCharts, type Query } from './ask';
import { CatalogView } from './catalog';
import { allowChart, useHub, type HubQuestion } from './hub';
import { useCompared } from './compared';
import { useReleasesRead } from './installs';
import { chartTarget, HUB, isHub } from './model';
import { compareTarget, picksIn, picksText, togglePick, type Picked } from './picks';
import { isShow, isSort, shelfIn, STEP, type Show } from './shows';

const shows: Readonly<Record<Show, Pick<Query, 'installed' | 'updates' | 'deprecated'>>> = {
  all: { installed: false, updates: false, deprecated: 'any' }, installed: { installed: true, updates: false, deprecated: 'any' }, updates: { installed: false, updates: true, deprecated: 'any' },
  current: { installed: false, updates: false, deprecated: 'no' }, deprecated: { installed: false, updates: false, deprecated: 'only' },
};

/** The charts of all sources. */
export function Catalog({ context }: { readonly context: CustomPageContextV1 }) {
  const { plugin, route: { params }, setParams, openPage } = context;
  const compared = useCompared(context), { where } = compared, charts = useCharts(plugin, compared), now = useNow(), kube = useServerVersion(plugin, compared.id);
  useReleasesRead(plugin, compared.id);
  const view = params.view === 'list' ? 'list' : 'cards', show = isShow(params.show) ? params.show : 'all', sort = isSort(params.sort) ? params.sort : 'match', text = params.q ?? '', source = params.source ?? '';
  const query = useMemo((): Query => ({ query: text.trim().slice(0, 100), sources: source ? [source] : [], sort, ...(kube ? { kubeVersion: kube } : {}), ...shows[show] }), [text, source, sort, kube, show]);
  // More of the same list, until it is another one. That the cluster says its Kubernetes, or goes, makes none.
  const key = JSON.stringify([text, source, sort, show, view]), [more, setMore] = useState({ key, steps: 1 }), steps = more.key === key ? more.steps : 1;
  const catalog = useCatalog(plugin, charts, query, steps * STEP[view]), { again } = catalog;
  // The hub is asked only for what was sent (`hub.ts`). A search was sent with the words that `hub` has: with another key it is another one. In a category it is a search of that category.
  const shelf = shelfIn(params.cat), words = text.trim(), asks = catalog.page?.hub === true && show === 'all' && (source === '' || source === HUB);
  const question = useMemo((): HubQuestion | undefined => !asks ? undefined : !words ? shelf?.question : params.hub === words ? { ...shelf?.question, query: words.slice(0, 100) } : undefined, [asks, shelf?.id, words, params.hub]);
  const hub = useHub(plugin, charts, question, params.sort === 'updated' ? 'updated' : shelf ? 'stars' : 'match', useMemo(() => catalog.page?.sources.map(({ id, state }) => `${id} ${state}`).join('\n'), [catalog.page]));
  const picks = useMemo(() => picksIn(params.pick), [params.pick]), latest = useRef({ params, setParams });
  useEffect(() => { latest.current = { params, setParams }; });
  const toggle = useCallback((pick: Picked) => { const { params: at, setParams: set } = latest.current; set(written({ ...at, pick: picksText(togglePick(picksIn(at.pick), pick)) })); }, []);
  // The indexes and the releases can change while a person is elsewhere, and both are on this computer.
  useEffect(() => { window.addEventListener('focus', again); return () => { window.removeEventListener('focus', again); }; }, [again]);
  return <CatalogView catalog={catalog} hub={hub} shelf={shelf} view={view} show={show} sort={sort} text={text} source={source} now={now} compared={compared} picks={picks} toggle={toggle}
    compare={() => { for (const { source: of, name } of picks) if (isHub(of)) allowChart(of, name); openPage?.(compareTarget(where, picks)); }}
    change={(next: Params) => { setParams(written({ ...params, ...next })); }} showMore={() => { setMore({ key, steps: steps + 1 }); }}
    open={ref => { openPage?.(chartTarget({ ...ref, ...where })); }} openSources={of => { openPage?.({ page: SOURCES_PAGE, params: written({ source: of }) }); }} openReleases={() => { openPage?.({ page: where.here ? RELEASES_PAGE : ALL_RELEASES_PAGE }); }} />;
}
