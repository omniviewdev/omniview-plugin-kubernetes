import { useMemo } from 'react';

import type { KindRow } from '../kinds/definition';
import { STUCK_LEAVING_MS } from '../kinds/leaving';
import type { Rule } from '../kinds/verdicts';

import { failingOf, type FailingRow } from './observation';
import { useNow } from './useNow';

/** `failingOf` the rows, and again at each instant that turns one failing with nothing changed in the data: its deletion has taken long. */
export function useFailingRows<TRow extends KindRow>(rows: readonly TRow[], rule: Rule<TRow> | undefined): readonly FailingRow[] {
  // The instants at which the rows that are leaving have taken too long: found once for the rows, because the clock asks at every render.
  const turns = useMemo(() => rows.flatMap((row) => {
    const { leaving } = row as { readonly leaving?: number };
    return leaving === undefined ? [] : [leaving + STUCK_LEAVING_MS + 1];
  }), [rows]);
  const now = useNow((at) => {
    const next = turns.reduce((first, turn) => (turn > at && turn < first ? turn : first), Infinity);
    return next === Infinity ? undefined : next;
  });

  return useMemo(() => failingOf(rows, rule, now), [rows, rule, now]);
}
