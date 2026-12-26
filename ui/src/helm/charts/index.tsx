import type { CustomPageContextV1, CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';

import type { ObjectVisual } from '../contribution';
import { CHART_VISUAL } from '../look';

import { Catalog } from './catalogPage';
import { Chart } from './chartPage';
import { CHART_PAGE, CHARTS_PAGE } from './model';

/** The pages about charts that are not installed. A chart is the same in each cluster, so they are read in no connection. */
export const chartPages = (objectVisual: ObjectVisual): Readonly<Record<typeof CHARTS_PAGE | typeof CHART_PAGE, CustomPageV1>> => ({
  [CHARTS_PAGE]: { kind: 'custom', scope: 'plugin', title: 'Chart catalog', icon: 'archive', layout: 'pane', Body: Catalog },
  // Another chart is another page. Another version of it is the same one.
  [CHART_PAGE]: {
    kind: 'custom', scope: 'plugin', title: 'Helm chart', icon: 'archive', layout: 'frame',
    definition: { kind: 'Chart', tile: { icon: 'archive', tone: 'blue', type: CHART_VISUAL }, identity: { name: 'name', facets: ['source'] }, list: { page: CHARTS_PAGE, label: 'Chart catalog' } },
    Body: ({ context }: { readonly context: CustomPageContextV1 }) => <Chart key={`${context.route.params.source}/${context.route.params.name}`} context={context} objectVisual={objectVisual} />,
  },
});
