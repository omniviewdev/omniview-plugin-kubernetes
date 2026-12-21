import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';

import { sumCounts } from './count';
import { getOpenCounts, openKey, openKeyParts } from './openCounts';
import { ALL_NAMESPACES, countScopes, type NamespaceScope } from './scope';

// What the sidebar keeps beside what it draws: the last number it was told for each kind and namespace of each connection. It outlives the sidebar's own mounts (a rail switch unmounts the sidebar and mounts it again), so a sidebar that comes back draws what it
// had while its bindings are read again, and it is held here, apart from the hook that draws it, so that code that only wants to know a number (a prefetch deciding whether a list is too big to read ahead) need not import the sidebar. It is a memory of answers
// the host gave and never a source of counts: nothing here reads, and nothing here is newer than the binding it was told by.

/** The last answer for each part of a count, by `openKey` of the part: a number, or `null` for a part that was read and has no number to say (a lower bound, a type the history does not count, a refusal). */
const answers = new Map<string, ShellCount | null>();
/** The size evidence of a part whose count the host said is a lower bound: at least this many. It is never drawn; it keeps the prefetch's size guard for a collection too large to count. */
const bounds = new Map<string, number>();

/** Remembers what the host last said of one part of a count: a number, or none, and a lower bound when the host gave one. */
export function rememberCount(key: string, count: ShellCount | null, atLeast?: number): void {
  answers.set(key, count);
  if (atLeast === undefined) {
    bounds.delete(key);
  } else {
    bounds.set(key, atLeast);
  }
}

/** What the sidebar last had for one part of a count, or `undefined` when it never had one. */
export function recalledCount(key: string): ShellCount | null | undefined {
  return answers.get(key);
}

/** Forgets the numbers of one connection: it is not there any more, so nothing it said is true. */
export function forgetConnectionCounts(plugin: string, connection: string): void {
  for (const key of [...answers.keys()]) {
    const owner = openKeyParts(key);
    if (owner.plugin === plugin && owner.connection === connection) {
      answers.delete(key);
      bounds.delete(key);
    }
  }
}

/** Forgets every number. For tests, which share this module. */
export function forgetSidebarCounts(): void {
  answers.clear();
  bounds.clear();
}

/**
 * The last number the plugin has for how many objects a kind has in a scope, from an open list of it or from the sidebar's own answers, or `undefined` when it has none (nothing counted it, or it cannot count it). It reads and schedules nothing: it says
 * what is known, as a person who looks at the sidebar would. An estimate is its number.
 */
export function lastCount(plugin: string, connection: string, kind: { readonly type: string; readonly namespaced: boolean }, scope: NamespaceScope): number | undefined {
  const counted = kind.namespaced ? scope : ALL_NAMESPACES;
  const listed = getOpenCounts().get(openKey(plugin, connection, kind.type, counted));
  const count = listed !== undefined ? listed : sumCounts(countScopes(counted).map((part) => {
    const key = openKey(plugin, connection, kind.type, part);
    const answer = answers.get(key);
    // A part that is a lower bound has no number to draw, and a size to know: at least that many, which is enough to leave a large kind unread.
    return answer === null ? bounds.get(key) ?? null : answer;
  }));
  return count === null ? undefined : typeof count === 'number' ? count : count.value;
}
