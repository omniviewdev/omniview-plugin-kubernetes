import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';
import type { Count } from '@omniviewdev/runtime/ui/v2';

// What a source page says it holds (`sourcePage.count`, the plugin's Q1) and what the sidebar's entry draws for it. The entry draws a number only when it knows one: an exact count is the number, an estimate is
// the number marked approximate (the host draws it with a tilde and names it "about"), and anything else is `null`, which holds the slot with nothing in it: no dash, and no zero, for a count it does not have.

/** The counts of the sidebar's entries, by the id of the page each entry opens. An entry that is not in it has no count to draw. */
export type SidebarCounts = ReadonlyMap<string, ShellCount | null>;

/** The wire's number: an unsigned decimal with no sign, no fraction, no grouping and no leading zero. What else a string holds is not read as the nearest number. */
const CANONICAL = /^(0|[1-9]\d*)$/;

/**
 * The count a sidebar entry draws for what a page says it holds. `null`: nothing to draw yet (the page is not here, the source cannot say, the count is of a kind or a value this does not know, or
 * the number is beyond what a number holds exactly, where rounding it would make it a wrong count).
 */
export function sidebarCount(count: Count | undefined): ShellCount | null {
  if (count === undefined || (count.kind !== 'exact' && count.kind !== 'estimate')) {
    return null;
  }

  const { value } = count;
  if (value === undefined || !CANONICAL.test(value)) {
    return null;
  }

  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    return null;
  }

  return count.kind === 'exact' ? number : { value: number, approximate: true };
}

/**
 * The count of an entry that is the sum of several reads: a choice of several namespaces is counted by one read for each (`useSidebarCounts`), because the backend has no count for several. `undefined` is a part that was not read yet and `null` one
 * that was and has no number to say (unknown, failed, refused): the sum is `null` while any part is either, for a partial sum is a wrong count and a zero for a part that was not read is a wrong zero. It is approximate when a part is, and `null` when
 * it is beyond what a number holds exactly, as a count is (`sidebarCount`). A sum of no part is no count.
 */
export function sumCounts(parts: ReadonlyArray<ShellCount | null | undefined>): ShellCount | null {
  if (parts.length === 0) {
    return null;
  }

  let total = 0;
  let approximate = false;
  for (const part of parts) {
    if (part === null || part === undefined) {
      return null;
    }

    if (typeof part === 'number') {
      total += part;
    } else {
      total += part.value;
      approximate = true;
    }
  }

  if (!Number.isSafeInteger(total)) {
    return null;
  }

  return approximate ? { value: total, approximate: true } : total;
}
