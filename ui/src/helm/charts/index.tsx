import type { CustomPageContextV1, CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { ReactNode } from 'react';

import { useCarried } from '../connected';
import type { ObjectVisual } from '../contribution';
import { useRecordOpen } from '../host';
import { CHART_VISUAL } from '../look';

import { Catalog } from './catalogPage';
import { Chart } from './chartPage';
import { ChartComparison } from './comparison';
import { CHART_PAGE, CHARTS_PAGE, CLUSTER_CHART_PAGE, CLUSTER_CHARTS_PAGE } from './model';
import { CLUSTER_COMPARE_PAGE, COMPARE_CHARTS_PAGE } from './picks';

type PageProps = { readonly context: CustomPageContextV1 };
/** A page about charts in the cluster of its tab. It asks by way of that cluster, so without it there is no answer. */
function InCluster({ context, search, children }: PageProps & { /** What the catalog outside keeps of the address. */ readonly search?: PageProps['context']['route']['params'] | undefined; readonly children: ReactNode }) {
  useRecordOpen(context);
  return useCarried(context, { label: 'Chart catalog', page: CHARTS_PAGE, params: search }).missing ?? children;
}

/** The pages about charts that are not installed. A chart is the same in each cluster, so they are read in no connection, and in one where a person came from its tree. */
export function chartPages(objectVisual: ObjectVisual) {
  const catalog = { kind: 'custom', title: 'Chart catalog', icon: 'archive', layout: 'pane' } as const, beside = { kind: 'custom', title: 'Compare charts', icon: 'git-compare', layout: 'frame' } as const;
  // Another chart is another page. Another version of it is the same one.
  const chart = (list: string) => ({
    kind: 'custom', title: 'Helm chart', icon: 'archive', layout: 'frame',
    definition: { kind: 'Chart', tile: { icon: 'archive', tone: 'blue', type: CHART_VISUAL }, identity: { name: 'name', facets: ['source'] }, list: { page: list, label: 'Chart catalog' } },
  } as const);
  const One = ({ context }: PageProps) => <Chart key={`${context.route.params.source}/${context.route.params.name}`} context={context} objectVisual={objectVisual} />;
  return {
    [CHARTS_PAGE]: { ...catalog, scope: 'plugin', Body: Catalog },
    [CHART_PAGE]: { ...chart(CHARTS_PAGE), scope: 'plugin', Body: One },
    [COMPARE_CHARTS_PAGE]: { ...beside, scope: 'plugin', Body: ChartComparison },
    [CLUSTER_COMPARE_PAGE]: { ...beside, scope: 'connection', Body: ({ context }: PageProps) => <InCluster context={context} search={{ pick: context.route.params.charts }}><ChartComparison context={context} /></InCluster> },
    [CLUSTER_CHARTS_PAGE]: { ...catalog, scope: 'connection', Body: ({ context }: PageProps) => <InCluster context={context} search={context.route.params}><Catalog context={context} /></InCluster> },
    [CLUSTER_CHART_PAGE]: { ...chart(CLUSTER_CHARTS_PAGE), scope: 'connection', Body: ({ context }: PageProps) => <InCluster context={context}><One context={context} /></InCluster> },
  } as const satisfies Readonly<Record<string, CustomPageV1>>;
}
