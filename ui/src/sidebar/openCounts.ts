import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';

import { ALL_NAMESPACES, scopeKey, type NamespaceScope } from './scope';

// The counts of the lists that are open. A list that is on screen knows how many objects its kind has, live and from the very source it lists, so the sidebar draws that number for the kind and does not ask for
// it a second time (`useSidebarCounts`). The list and the sidebar are two components of the host that share nothing but this module, so it is module-level: a list publishes the count it knows while it is
// mounted (`useKindPage`) and takes it back when it goes, and the sidebar reads what is published.
//
// A list is published under the plugin, the connection, the type and the namespaces it reads: its count is of those, and answers a count of those and of no others. Keep-alive tabs keep their lists mounted, so every list that is mounted speaks for its kind;
// two lists of one kind (a kind open in two tabs) both speak, and the kind stays open until both are gone. Of two lists of one kind the later one speaks, unless it has no number yet: then the earlier number stands.
//
// A claim is one of three things, and they are not the same state:
//   - a number: the list's count;
//   - `undefined`: pending. The list is open and has no number yet (it is loading, or its first page says no count). The kind is the list's, so the sidebar reads nothing for it, but it keeps drawing the number it already has;
//   - `null`: the source cannot count (a read the user may not make). The sidebar draws nothing for the kind.

/** What a list says of its count: a number, `undefined` (pending: no number yet) or `null` (it cannot count). */
export type OpenCount = ShellCount | null | undefined;

/** The claims by key. A key whose list is pending is in the map, with `undefined`. */
export type OpenCounts = ReadonlyMap<string, OpenCount>;

export type OpenCountClaim = {
  update: (count: OpenCount) => void;
  withdraw: () => void;
};

/** What the sidebar is told besides "something changed": the first list of a key that opened, or the last list of a key that went, with the number it had said. */
export type OpenCountEvent =
  | { readonly claimed: string }
  | { readonly withdrawn: { readonly key: string; readonly count: OpenCount } };

type Publication = { readonly key: string; count: OpenCount };

/** The lists that are open, in the order they opened. */
let publications: readonly Publication[] = [];
/** What the sidebar reads: the same map until a count is published or withdrawn. */
let snapshot: OpenCounts = new Map();
const listeners = new Set<(event?: OpenCountEvent) => void>();

/**
 * Which list a count is of. The parts are encoded, so that no name can pass for the join of two others. `scope` is what the list reads: every namespace when it is not said, and for a kind that lives in no namespace, whatever is chosen (the list reads the
 * same objects in any choice). A choice is one key however it was made.
 */
export function openKey(plugin: string, connection: string, type: string, scope: NamespaceScope = ALL_NAMESPACES): string {
  return JSON.stringify([plugin, connection, type, scopeKey(scope)]);
}

/** What `openKey` joined. The scope is the key of a scope (`scopeOfKey`). */
export function openKeyParts(key: string): { readonly plugin: string; readonly connection: string; readonly type: string; readonly scope: string } {
  const [plugin, connection, type, scope] = JSON.parse(key) as [string, string, string, string];
  return { plugin, connection, type, scope };
}

function change(next: readonly Publication[], event?: OpenCountEvent): void {
  publications = next;
  const claims = new Map<string, OpenCount>();
  // A later publication of a key replaces an earlier one in the map: the later list speaks, unless it is pending, which says nothing.
  for (const { key, count } of next) {
    if (count !== undefined || !claims.has(key)) {
      claims.set(key, count);
    }
  }

  snapshot = claims;
  for (const listener of [...listeners]) {
    listener(event);
  }
}

/**
 * Claims the count while the list is open. `undefined` is pending: the list has no number yet and the sidebar keeps what it draws. `null` means the source cannot count, not that another source should answer.
 * Update the same claim as counts change, and withdraw it when the list goes.
 */
export function publishOpenCount(key: string, count: OpenCount): OpenCountClaim {
  const publication: Publication = { key, count };
  change([...publications, publication], snapshot.has(key) ? undefined : { claimed: key });
  return {
    update(value) {
      // A list that had a number and has none for a moment (its data is being revalidated) still says the number it had: pending never takes a number back.
      const held = publication.count !== undefined && publication.count !== null;
      if (value !== publication.count && !(value === undefined && held) && publications.includes(publication)) {
        publication.count = value;
        change(publications);
      }
    },
    withdraw() {
      if (publications.includes(publication)) {
        const rest = publications.filter((candidate) => candidate !== publication);
        change(rest, rest.some(({ key: other }) => other === key) ? undefined : { withdrawn: { key, count: publication.count } });
      }
    },
  };
}

export function getOpenCounts(): OpenCounts {
  return snapshot;
}

/** The listener is told the event when a first list claims a key (so the sidebar can retire its own read) and when the last list of a key goes (so it can keep the number that list had said). */
export function subscribeOpenCounts(listener: (event?: OpenCountEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forgets every list. For tests, which share this module: a list that was open before it takes nothing back after it. */
export function resetOpenCounts(): void {
  if (publications.length > 0) {
    change([]);
  }
}
