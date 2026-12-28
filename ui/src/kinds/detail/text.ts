import type { TagItem } from '@omniviewdev/kit';

// The words the Details card of an object says, from what the API serves of it. They are the mock's own formats (MOCK k8s-resource-definitions.js: `strategyText`, `retentionText`, `selectorCell`,
// `describeCron`, `counted`, `stampOf`): the values are the API's and the presentation is the mock's (decision A19). Pure and time-free: a moment is the view's, which keeps it current.

/** `10 revisions`, `1 key`: the number, grouped by thousands, and its noun, plural unless it is one. */
export const counted = (value: number, word: string): string => `${value.toLocaleString('en-US')} ${word}${value === 1 ? '' : 's'}`;

/** `a, b, c, +2 more ports`: the first `shown` of the items, then how many were left out, so that what a bound cuts is said and never silently lost. */
export function firstOf(items: readonly string[], shown: number, noun: string, separator = ', '): string {
  const all = items.join(separator);
  if (items.length <= shown && all.length <= TEXT_ROOM) {
    return all;
  }

  // Whole items only, and the suffix kept inside the room the host keeps: the host clips what is past it, and the count must not be what it clips.
  const suffix = (left: number): string => `${separator}+${left.toLocaleString('en-US')} more ${noun}`;
  let kept = Math.min(shown, items.length);
  while (kept > 1 && items.slice(0, kept).join(separator).length + suffix(items.length - kept).length > TEXT_ROOM) {
    kept -= 1;
  }

  return `${items.slice(0, kept).join(separator)}${suffix(items.length - kept)}`;
}

/** The longest a text of a cell or a row's line is before the host clips it. */
const TEXT_ROOM = 512;

/** The longest title the host reads (its contract, K2c-2): a longer one is dropped and the page says "not found" for a deleted object. */
const MAX_TITLE = 120;
const DELETED = ' was deleted';

/** `cart-api was deleted`: the title of the page of an object that was deleted while it was open. A name that would make the title longer than the host reads (a name may have 253 characters) is cut with an ellipsis; the suffix stays. */
export function deletedTitle(name: string): string {
  const room = MAX_TITLE - DELETED.length;
  return `${name.length <= room ? name : `${name.slice(0, room - 1)}…`}${DELETED}`;
}

/** `2026-11-17 02:08 UTC`: the instant, to the minute, in UTC (the mock's `stampOf`). Undefined for what is not a time. */
export function utcStamp(value: string | number | undefined): string | undefined {
  const time = new Date(typeof value === 'number' ? value : Date.parse(value ?? ''));
  return Number.isNaN(time.getTime()) ? undefined : `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** A count or a percentage as the API wrote it (`maxSurge` is `1` or `25%`); nothing for what is neither. */
export function intOrString(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return String(value);
  }

  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** How a workload replaces its Pods, as the API states it: the type, and the limits of a rolling update. */
export type StrategyDetail = {
  readonly type?: string | undefined;
  readonly maxSurge?: string | undefined;
  readonly maxUnavailable?: string | undefined;
  readonly partition?: string | undefined;
};

/** `Rolling update · max surge 25%, max unavailable 25%`, `Recreate`, `On delete`: the mock's `strategyText`. Nothing for a workload that states no type. */
export function strategyText(strategy: StrategyDetail | undefined): string | undefined {
  if (strategy?.type === undefined || strategy.type === '') {
    return undefined;
  }

  if (strategy.type !== 'RollingUpdate') {
    return strategy.type === 'OnDelete' ? 'On delete' : strategy.type;
  }

  const limits = [
    strategy.maxSurge === undefined ? undefined : `max surge ${strategy.maxSurge}`,
    strategy.maxUnavailable === undefined ? undefined : `max unavailable ${strategy.maxUnavailable}`,
    strategy.partition === undefined ? undefined : `partition ${strategy.partition}`,
  ].filter((limit): limit is string => limit !== undefined);
  return `Rolling update${limits.length === 0 ? '' : ` · ${limits.join(', ')}`}`;
}

/** What becomes of a StatefulSet's claims when it is deleted or scaled down, as the API states it. */
export type RetentionDetail = { readonly whenDeleted?: string | undefined; readonly whenScaled?: string | undefined };

/** `Kept on delete and scale-down`, `Removed on delete, kept on scale-down`: the mock's `retentionText`. Nothing for a StatefulSet that states no policy. */
export function retentionText(policy: RetentionDetail | undefined): string | undefined {
  if (policy === undefined) {
    return undefined;
  }

  const deleted = policy.whenDeleted === 'Delete';
  const scaled = policy.whenScaled === 'Delete';
  const word = (remove: boolean) => (remove ? 'removed' : 'kept');
  return deleted === scaled ? `${deleted ? 'Removed' : 'Kept'} on delete and scale-down` : `${deleted ? 'Removed' : 'Kept'} on delete, ${word(scaled)} on scale-down`;
}

/** A label selector as the API states it: a map of labels (a Service's selector is only this) and the expressions of a workload's. */
export type SelectorDetail = {
  readonly matchLabels?: Readonly<Record<string, string>> | undefined;
  readonly matchExpressions?: ReadonlyArray<{ readonly key: string; readonly operator: string; readonly values?: readonly string[] | undefined }> | undefined;
};

/** A selector as chips (the mock's `selectorCell`): a key and its value for each label, then a line, `env In (prod, stage)`, for each expression. */
export function selectorItems(selector: SelectorDetail | undefined): readonly TagItem[] {
  return [
    ...Object.entries(selector?.matchLabels ?? {}).map(([key, value]) => ({ key, value })),
    ...(selector?.matchExpressions ?? []).map((item) => ({ key: `${item.key} ${item.operator}${item.values === undefined || item.values.length === 0 ? '' : ` (${item.values.join(', ')})`}` })),
  ];
}

const CRON_ALIAS: Readonly<Record<string, string>> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const two = (value: string): string => value.padStart(2, '0');

/** A whole number written in the field and not above the field's last value: not a list, a range, a step or a name, and not a value the field cannot hold. */
const within = (value: string | undefined, last: number): value is string => /^\d+$/.test(value ?? '') && Number(value) <= last;

/**
 * The step of a field written as an asterisk, a slash and a step, when every gap between its moments is that step: when it divides the field's range (15 of the minutes, 6 of the hours). A step that does not
 * divide it starts again at the top of the next period, so one gap is shorter than the others (the 40 of the minutes runs at :00 and :40 and again twenty minutes later; the 5 of the hours at 0, 5, 10, 15 and
 * 20 o'clock and again four hours later): it has no words, because a sentence that is not true of every gap is worse than none.
 */
function evenStep(field: string | undefined, range: number): number | undefined {
  if (!/^\*\/\d+$/.test(field ?? '')) {
    return undefined;
  }

  const step = Number((field ?? '').slice(2));
  return step >= 1 && step < range && range % step === 0 ? step : undefined;
}

/**
 * A schedule in words, for the schedules people write (the mock's `describeCron`): `Every 15 minutes`, `Every day at 03:30`. The mock says words for any step, which is wrong where the step does not divide its
 * field (above), and `kubectl describe` prints the expression only. Nothing for a schedule it has no exact words for (a list, a range, a step over a range, a value outside its field, the 29th to the 31st,
 * which the months that lack them skip): the cell shows the expression.
 */
export function describeCron(expression: string): string | undefined {
  const [minute, hour, day, month, weekday] = (CRON_ALIAS[expression] ?? expression).trim().split(/\s+/);
  if (month !== '*' || minute === undefined) {
    return undefined;
  }

  const everyMinuteStep = hour === '*' && day === '*' && weekday === '*' ? evenStep(minute, 60) : undefined;
  if (everyMinuteStep !== undefined) {
    return everyMinuteStep === 1 ? 'Every minute' : `Every ${everyMinuteStep} minutes`;
  }

  if (!within(minute, 59)) {
    return undefined;
  }

  if (hour === '*' && day === '*' && weekday === '*') {
    return `Every hour at :${two(minute)}`;
  }

  const everyHourStep = day === '*' && weekday === '*' ? evenStep(hour, 24) : undefined;
  if (everyHourStep !== undefined) {
    return everyHourStep === 1 ? `Every hour at :${two(minute)}` : `Every ${everyHourStep} hours at :${two(minute)}`;
  }

  if (!within(hour, 23)) {
    return undefined;
  }

  if (day === '*' && weekday === '*') {
    return `Every day at ${two(hour)}:${two(minute)}`;
  }

  if (day === '*' && within(weekday, 7)) {
    return `Every ${WEEKDAYS[Number(weekday) % 7] ?? ''} at ${two(hour)}:${two(minute)}`;
  }

  if (within(day, 28) && Number(day) >= 1 && weekday === '*') {
    return `Monthly on day ${Number(day)} at ${two(hour)}:${two(minute)}`;
  }

  return undefined;
}

/**
 * What a workload's Replicas row says instead of how many of its Pods are up to date while its status describes an older spec (`statusBehind` in `./object.ts`): the counts of that status are against the older
 * template. It is so for a moment after every change, so it is no longer than `up to date`: a row that grew would wrap the card and move what is under it, twice per change.
 */
export const UPDATING = 'updating';
