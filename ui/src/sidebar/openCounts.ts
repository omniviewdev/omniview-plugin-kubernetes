import type { ShellCount } from '../contract/shell';

import { ALL_NAMESPACES, scopeKey, type NamespaceScope } from './scope';

// The counts of the lists that are open. A list that is on screen knows how many objects its kind has, live and from the very source it lists, so the sidebar draws that number for the kind and does not ask for
// it a second time (`useSidebarCounts`). The list and the sidebar are two components of the host that share nothing but this module, so it is module-level: a list publishes the count it knows while it is
// mounted (`useKindPage`) and takes it back when it goes, and the sidebar reads what is published.
//
// A list is published under the plugin, the connection, the type and the namespaces it reads: its count is of those, and answers a count of those and of no others. Keep-alive tabs keep their lists mounted, so every list that is mounted speaks for its kind;
// two lists of one kind (a kind open in two tabs) both speak, the later one first, and the kind stays open until both are gone.

export type OpenCounts = ReadonlyMap<string, ShellCount | null>;

export type OpenCountClaim = {
  update: (count: ShellCount | null) => void;
  withdraw: () => void;
};

type Publication = { readonly key: string; count: ShellCount | null };

/** The lists that are open, in the order they opened. */
let publications: readonly Publication[] = [];
/** What the sidebar reads: the same map until a count is published or withdrawn. */
let snapshot: OpenCounts = new Map();
const listeners = new Set<(claimed?: string) => void>();

/**
 * Which list a count is of. The parts are encoded, so that no name can pass for the join of two others. `scope` is what the list reads: every namespace when it is not said, and for a kind that lives in no namespace, whatever is chosen (the list reads the
 * same objects in any choice). A choice is one key however it was made.
 */
export function openKey(plugin: string, connection: string, type: string, scope: NamespaceScope = ALL_NAMESPACES): string {
  return JSON.stringify([plugin, connection, type, scopeKey(scope)]);
}

function change(next: readonly Publication[], claimed?: string): void {
  publications = next;
  // A later publication of a key replaces an earlier one in the map: the later list speaks.
  snapshot = new Map(next.map(({ key, count }) => [key, count]));
  for (const listener of [...listeners]) {
    listener(claimed);
  }
}

/**
 * Claims the count while the list is open. Null means the count is unknown, not that another source should answer.
 * Update the same claim as counts change, and withdraw it when the list goes.
 */
export function publishOpenCount(key: string, count: ShellCount | null): OpenCountClaim {
  const publication: Publication = { key, count };
  change([...publications, publication], snapshot.has(key) ? undefined : key);
  return {
    update(value) {
      if (value !== publication.count && publications.includes(publication)) {
        publication.count = value;
        change(publications);
      }
    },
    withdraw() {
      if (publications.includes(publication)) {
        change(publications.filter((candidate) => candidate !== publication));
      }
    },
  };
}

export function getOpenCounts(): OpenCounts {
  return snapshot;
}

/** When a first list claims a key, pass it so the sidebar can retire its own read. */
export function subscribeOpenCounts(listener: (claimed?: string) => void): () => void {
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
