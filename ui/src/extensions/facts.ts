// The rules every fact of every point of this plugin is made by (`ui/extension-points/index.ts` says what the facts mean; the host's wire contract says what it takes). A fact that is not known is ABSENT: no `''`, no `0`, no `[]` made up
// for it, so that a condition on it never matches. A text or a list is published whole or not at all, within the host's bounds, and never cut: a cut list says a different thing.

/** The host's bounds on a fact (`MAX_LIST_ITEMS`, `MAX_LIST_ITEM` and the string bound of the runtime's wire contract). */
const MAX_TEXT = 4096;
const MAX_ITEMS = 64;
const MAX_ITEM = 256;

/** A fact that is text: the string when there is one the host takes whole, never an empty one made up for a missing value. */
export function text(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' && value.length <= MAX_TEXT ? value : undefined;
}

/** A fact that is a list: the list when the host takes it whole (at most 64 entries of at most 256 units, none empty), else nothing. A list is never cut: a cut list says a different thing. */
export function list(values: readonly string[] | undefined): readonly string[] | undefined {
  return values !== undefined &&
    values.length <= MAX_ITEMS &&
    values.every((value) => value !== '' && value.length <= MAX_ITEM)
    ? values
    : undefined;
}

/** A fact that is a count: a whole number that is not negative. */
export function count(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** An RFC 3339 time (`2026-11-30T06:04:12Z`), which is how the API server writes `metadata.creationTimestamp`. */
const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A fact that is a time: the text the object says when it is an RFC 3339 time of a real date, else nothing. */
export function timestamp(value: string | undefined): string | undefined {
  return value !== undefined && RFC_3339.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

/** The members that have a value. An absent fact is a missing key, never an `undefined` (the host refuses the one and keeps the other). */
export function defined<T extends Record<string, unknown>>(
  facts: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(facts).filter(([, value]) => value !== undefined),
  ) as { [K in keyof T]?: Exclude<T[K], undefined> };
}
