import { ResourceGlyph } from '@omniviewdev/kit';
import * as host from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { PROVIDER } from './host';
import { RELEASE_TYPE } from './releases';

// How a chart looks. The window's store says it, as for every object: a rule of the person or of a pack, else the logo that the chart brings, which the host fetches, else the icon of a known product. A release is a record, so its row has
// a key of its own. A chart that nobody installed has none, so the store is asked what a release of it would look like: both then look the same. Nothing here loads an address.

/** What a chart says of itself that decides it. */
export type ChartLook = { readonly name: string; readonly icon?: string | undefined; readonly sources?: readonly string[] | undefined };
/** The icon of every chart that has none of its own. */
export const CHART_VISUAL = host.typeVisualKey(PROVIDER, 'helm:charts');

// The host takes a text of 256 bytes and a list of 16. What the plugin answers fits, but for the sources of a package, which it answers whole.
const fits = (text: string) => text.length <= 256;
// A host that predates the key has an entry without it. It is read from the namespace, so that such a host still loads the plugin, and every chart keeps the generic icon there.
const keyOf = typeof host.describedVisualKey === 'function' ? ({ name, icon, sources }: ChartLook) => host.describedVisualKey(PROVIDER, RELEASE_TYPE, { chart: name, chartIcon: icon, chartSources: sources?.filter(fits).slice(0, 8) }) : () => undefined;

/** The key of the visual of a chart, which the store follows while this is mounted. */
export function useChartVisual(chart: ChartLook | undefined): string | undefined {
  const name = chart?.name, icon = chart?.icon, sources = chart?.sources;
  const key = useMemo(() => name ? keyOf({ name, icon, sources }) : undefined, [name, icon, sources]);
  host.useWatchedVisual(key);
  return key;
}

/** A chart in a list or on a card. */
export function ChartMark({ chart, size = 20 }: { readonly chart: ChartLook; readonly size?: 16 | 20 | 24 }) {
  return <ResourceGlyph visual={useChartVisual(chart)} type={CHART_VISUAL} fallback="archive" tone="blue" size={size} label={chart.name} />;
}
