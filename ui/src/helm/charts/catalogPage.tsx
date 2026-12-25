import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, useMemo, useState } from 'react';

import { useCarried } from '../connected';
import { useRecordOpen, useServerVersion } from '../host';
import { RELEASES_PAGE } from '../releases';
import { useNow } from '../source';
import { written } from '../useRelease';
import { SOURCES_PAGE } from '../sources/facts';
import type { Params } from '../views/facts';

import { useCatalog, useCharts, type Query } from './ask';
import { CatalogView } from './catalog';
import { chartTarget } from './model';
import { isShow, isSort, STEP, type Show } from './shows';

const shows: Readonly<Record<Show, Pick<Query, 'installed' | 'updates' | 'deprecated'>>> = {
  all: { installed: false, updates: false, deprecated: 'any' }, installed: { installed: true, updates: false, deprecated: 'any' }, updates: { installed: false, updates: true, deprecated: 'any' },
  current: { installed: false, updates: false, deprecated: 'no' }, deprecated: { installed: false, updates: false, deprecated: 'only' },
};

/** The charts of all sources. */
export function Catalog({ context }: { readonly context: CustomPageContextV1 }) {
  useRecordOpen(context);
  const { plugin, route: { params }, setParams, openPage } = context;
  const { id, missing } = useCarried(context), charts = useCharts(plugin, id), now = useNow(), kube = useServerVersion(plugin, id);
  const view = params.view === 'list' ? 'list' : 'cards', show = isShow(params.show) ? params.show : 'all', sort = isSort(params.sort) ? params.sort : 'match', text = params.q ?? '', source = params.source ?? '';
  const query = useMemo((): Query => ({ query: text.trim().slice(0, 100), sources: source ? [source] : [], sort, ...(kube ? { kubeVersion: kube } : {}), ...shows[show] }), [text, source, sort, kube, show]);
  // More of the same list, until it is another one.
  const key = JSON.stringify([query, view]), [more, setMore] = useState({ key, steps: 1 }), steps = more.key === key ? more.steps : 1;
  const catalog = useCatalog(plugin, charts, query, steps * STEP[view]), { again } = catalog;
  // The indexes and the releases can change while a person is elsewhere, and both are on this computer.
  useEffect(() => { window.addEventListener('focus', again); return () => { window.removeEventListener('focus', again); }; }, [again]);
  if (missing && !catalog.page) return missing;
  return <CatalogView catalog={catalog} view={view} show={show} sort={sort} text={text} source={source} now={now}
    change={(next: Params) => { setParams(written({ ...params, ...next })); }} showMore={() => { setMore({ key, steps: steps + 1 }); }}
    open={ref => { openPage?.(chartTarget(ref)); }} openSources={of => { openPage?.({ page: SOURCES_PAGE, params: written({ source: of }) }); }} openReleases={() => { openPage?.({ page: RELEASES_PAGE }); }} />;
}
