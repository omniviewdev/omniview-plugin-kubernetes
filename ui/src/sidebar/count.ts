import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';
import type { TypeCount } from '@omniviewdev/runtime/ui/v2';

/** The counts of the sidebar's entries, by the id of the page each entry opens. An entry that is not in it has no count to draw. */
export type SidebarCounts = ReadonlyMap<string, ShellCount | null>;

/**
 * What an entry draws for what the host says of its kind: the number, or the number marked approximate, which the host draws with a tilde and names "about". `null` holds the slot with nothing in it: the kind has no
 * number yet, or the person may not list it, or nobody could count it. No dash and no zero stands for a number that is not known.
 */
export function shellCount({ count, approximate }: TypeCount): ShellCount | null {
  if (count === undefined || !Number.isSafeInteger(count)) {
    return null;
  }

  return approximate === true ? { value: count, approximate: true } : count;
}
