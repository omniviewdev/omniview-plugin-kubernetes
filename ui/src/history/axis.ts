import { bucketMinutesFor, parseInstant, presetInForce, presetRange, presetsForRecord, type RangePresetValue, type TimeBand, type TimeSpan } from '@omniviewdev/kit';

// What the Topology tab's time strip is drawn for, and what its stretches say of one instant. The arithmetic that gives the range, the bars and the stretches from what the host read is the kit's (`presetRange`, `changeDensityOf`,
// `observedBandsOf`); this is only the way the tab puts it together. Pure: nothing reads a clock.

/**
 * What the strip is drawn for, from the clock and the start of the history (both instants, as text): the presets that show something, the one in force, the range it draws and the width of its bars. It is a function of its own because the
 * arithmetic is in `bigint`, and the React Compiler skips a hook that has a `bigint` literal in its body.
 */
export function stripOf(chosen: RangePresetValue, now: string, historyStart: string): { readonly presets: readonly RangePresetValue[]; readonly preset: RangePresetValue; readonly range: TimeSpan; readonly bucketMinutes: number; readonly start: bigint | undefined } {
  const start = parseInstant(historyStart);
  const nowCount = parseInstant(now) ?? 0n;
  const presets = presetsForRecord(nowCount, start);
  const preset = presetInForce(chosen, presets);
  const range = presetRange(preset, nowCount, start);
  return { presets, preset, range, bucketMinutes: bucketMinutesFor((parseInstant(range.to) ?? 0n) - (parseInstant(range.from) ?? 0n)), start };
}

/** What the stretches say of one instant: the stretch it is in, or `unknown` when none covers it (or none is known). */
export function whereAt(bands: readonly TimeBand[] | undefined, at: string): TimeBand['kind'] | 'unknown' {
  const point = parseInstant(at);
  if (bands === undefined || point === undefined) {
    return 'unknown';
  }

  for (const band of bands) {
    const from = parseInstant(band.span.from);
    const to = parseInstant(band.span.to);
    if (from !== undefined && to !== undefined && point >= from && point <= to) {
      return band.kind;
    }
  }

  return 'unknown';
}
