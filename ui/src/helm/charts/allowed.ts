import { useMemo } from 'react';

import { readyIn, useAnswer, type Charts } from './ask';
import { useAllAllowed } from './hub';
import { catalogOf, isRegistry } from './model';

const everything = { query: '', sources: [], sort: 'match', deprecated: 'any', installed: false, updates: false, offset: 0, limit: 1 };
const idsIn = (body: unknown): ReadonlySet<string> | undefined => { const page = catalogOf(body); return page && new Set(page.sources.map(({ id }) => id)); };

/** Whether each chart may be asked for. An address can name any registry, so one that is no source of this computer waits for a press, as Artifact Hub does. Undefined: the sources are not read yet. */
export function useMayAsk(plugin: string, charts: Charts, picks: readonly { readonly source: string; readonly name: string }[]): readonly (boolean | undefined)[] {
  const sent = useAllAllowed(picks), { answer } = useAnswer(plugin, charts, 'helm.charts.search', picks.some(({ source }, at) => !sent[at] && isRegistry(source)) ? everything : undefined, idsIn), listed = readyIn(answer), failed = answer?.state === 'failed';
  return useMemo(() => picks.map(({ source }, at) => sent[at] || (isRegistry(source) && (listed ? listed.has(source) : failed ? false : undefined))), [picks, sent, listed, failed]);
}
