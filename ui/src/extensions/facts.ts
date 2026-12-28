import { MANAGED_BY_LABEL } from './object';

// The rules the facts of this plugin's points are made by (`ui/extension-points/index.ts` says what the facts mean; the host's wire contract says what it takes). A fact that is not known is ABSENT: no `''`, no `0`, no `[]` made up
// for it, so that a condition on it never matches. A text or a list is published whole or not at all, within the host's bounds, and never cut: a cut list says a different thing.

/** The host's bound on a fact that is text (the string bound of the runtime's wire contract). */
const MAX_TEXT = 4096;

/** A fact that is text: the string when there is one the host takes whole, never an empty one made up for a missing value. */
export function text(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' && value.length <= MAX_TEXT ? value : undefined;
}

/** The members that have a value. An absent fact is a missing key, never an `undefined` (the host refuses the one and keeps the other). */
export function defined<T extends Record<string, unknown>>(
  facts: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(facts).filter(([, value]) => value !== undefined),
  ) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/** The extension that manages the object: the value of its OWN `extensions.omniview.dev/managed-by` label, never an empty one (an empty value is no value). The terminal point publishes it as `managedBy`. */
export function managerOf(labels: Readonly<Record<string, string>>): string | undefined {
  return text(labels[MANAGED_BY_LABEL]);
}
