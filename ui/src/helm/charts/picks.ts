import { written } from '../useRelease';
import { nameIn } from '../views/choice';

import { isHub, sourceLabel, type ChartRef, type Where } from './model';

// The charts that a person puts beside each other. They stand in the address of the catalog and of the comparison: `<source>/<name>/<version>/<mark>`, with a comma between two. Two sources can have a chart of one name, so the source is a part of each.

export const COMPARE_CHARTS_PAGE = 'helm-chart-comparison', CLUSTER_COMPARE_PAGE = 'helm-cluster-chart-comparison';
/** As many as fit beside each other. */
export const MOST = 4;
export type Picked = Pick<ChartRef, 'source' | 'name' | 'version' | 'mark'>;
export const pickKey = ({ source, name }: Picked) => `${source}/${name}`;

/** The same chart in another version, or at another address, is read anew. */
export const readKey = ({ source, name, version = '', mark = '' }: Picked) => [source, name, version, mark].map(encodeURIComponent).join('/').replace(/\/+$/, '');
/** Whose it is, by the name that nobody gives himself: that of the repository on Artifact Hub, else that of the source. */
export const pickWords = ({ source, name }: Picked) => `${name} · ${isHub(source) ? nameIn(source.slice('hub:'.length)) : sourceLabel(source)}`;

const decoded = (text: string) => { try { return decodeURIComponent(text); } catch { return ''; } };
export function picksIn(text: string | undefined): readonly Picked[] {
  const found = new Map<string, Picked>();
  for (const item of text?.split(',') ?? []) {
    const [source, name, version, mark] = item.split('/').map(decoded);
    if (source && name && found.size < MOST) { const pick = { source, name, version: version || undefined, mark: mark || undefined }; found.set(pickKey(pick), pick); }
  }
  return [...found.values()];
}
export const picksText = (picks: readonly Picked[]) => picks.map(readKey).join(',') || undefined;
export const togglePick = (picks: readonly Picked[], pick: Picked) => picks.some(item => pickKey(item) === pickKey(pick)) ? picks.filter(item => pickKey(item) !== pickKey(pick)) : [...picks, pick].slice(0, MOST);
export const compareTarget = ({ cluster, here }: Where, picks: readonly Picked[]) => ({ page: here ? CLUSTER_COMPARE_PAGE : COMPARE_CHARTS_PAGE, params: written({ cluster: here ? undefined : cluster, charts: picksText(picks) }) });
