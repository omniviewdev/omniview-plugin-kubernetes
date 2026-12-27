import { formatTime, formatUnit, type MeterReference, type SignalStatus, type UnitId } from '@omniviewdev/kit';
import type { SignalQuery, SignalResult } from '@omniviewdev/runtime/ui/v2';

// What the pages say of CPU and memory: the signals they read, and why a value is not there. A value that is absent is a dash with its reason, never 0.

export type Resource = 'cpu' | 'memory';

export const RESOURCES = [
  { id: 'cpu', label: 'CPU', signal: 'cpu.usage', unit: 'cores' },
  { id: 'memory', label: 'Memory', signal: 'memory.working_set', unit: 'bytes' },
] as const;

export const SIGNALS: readonly string[] = RESOURCES.map(({ signal }) => signal);

/** The time now, for a moment that is noted as something is seen to change. */
export const clockNow = (): number => Date.now();

/** A current value is asked for again this often: a metrics server renews its samples every 15 seconds, and a faster read answers the same. */
export const NOW_INTERVAL_MS = 15_000;

const NO_SAMPLE = 'No sample (not running, or older than 2 minutes).';
export const UNREAD = 'Could not be read.';
/** The person switched live values off, and nothing is held to show in place of one. */
export const OFF = 'Live metrics are off.';

/** Why a current value is not there. `ok` is here for an answer with no number in it. */
export const CURRENT_WORDS: Readonly<Record<SignalStatus, string>> = {
  ok: NO_SAMPLE,
  missing: NO_SAMPLE,
  unsupported: 'No metrics server in this cluster.',
  denied: 'The cluster refused this metrics read.',
  failed: UNREAD,
  invalid_context: UNREAD,
  invalid_mapping: UNREAD,
  ambiguous: UNREAD,
};

/** An amount as these pages say it: the kit's, with millicores named as the container tables name them (`250 mCPU`), since a bare `m` is read as metres. */
export function amount(value: number, unit: UnitId): string {
  return formatUnit(value, unit).replace(/ m$/, ' mCPU');
}

/** What is known of one current value: still being read, the value, or why there is none. */
export type MetricRead =
  | { readonly kind: 'pending' }
  | { readonly kind: 'value'; readonly value: number; readonly age?: string }
  | { readonly kind: 'none'; readonly reason: string };

/** A current value as the host answered it. */
export function currentRead({ status, series }: SignalResult): MetricRead {
  const value = status === 'ok' ? series[0]?.values[0] : undefined;
  return value === undefined || value === null ? { kind: 'none', reason: CURRENT_WORDS[status] } : { kind: 'value', value };
}

/** When an old value was read, after "Read": the clock, with the day where that is not today. A time, not an age, which would have to be drawn again to stay true. */
export function readWhen(readAt: number): string {
  const day = formatTime(readAt, 'date');
  const clock = formatTime(readAt, 'time').slice(0, 5);
  return day === formatTime(Date.now(), 'date') ? `at ${clock}` : `at ${day} ${clock}`;
}

/** The value this window last read of a current value, for where no read answers: with when it was read once it is old. */
export function lastRead(last: ReturnType<SignalQuery['lastOf']>): { readonly value: number; readonly age?: string } | undefined {
  const read = last === undefined ? undefined : currentRead(last.result);
  if (last === undefined || read?.kind !== 'value') {
    return undefined;
  }

  return last.old ? { value: read.value, age: readWhen(last.readAt) } : { value: read.value };
}

/**
 * A usage as a share of what it is read against (`24% of limit (500 mCPU)`), in the words the meters use, and the tone from 70% (warning) and from 90% (error). A target bounds nothing, so a usage against one has no tone: using more
 * than was asked for is ordinary.
 */
export function shareOf(used: number, of: MeterReference, unit: UnitId) {
  const share = used / of.value;
  const tone = of.role === 'target' || share < 0.7 ? undefined : share >= 0.9 ? ('error' as const) : ('warning' as const);
  return { words: `${formatUnit(share, 'ratio')} of ${of.name.toLowerCase()} (${amount(of.value, unit)})`, ...(tone === undefined ? {} : { tone }) };
}
