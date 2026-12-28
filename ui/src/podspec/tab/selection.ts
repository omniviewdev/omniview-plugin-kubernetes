import { useCallback, useSyncExternalStore } from 'react';

// The entry the Containers tab is on, kept for each page by the plugin and not by the tab: the host mounts the content of a tab only while the tab is shown, so a component's own state would be lost each time another tab is chosen, and a Pod
// that is read again would start the person over at the entry the tab opens on. A page is told apart by the connection, the namespace, the kind and the name (a Pod and a Deployment of one name are two pages). It is kept for as long as the window
// lives and no longer: it is never written to a storage, and the pages that were visited the longest ago are forgotten, so that the window holds no more of them than it can show.

/** What names the page the tab is of. */
export type SelectionPage = {
  readonly plugin: string;
  readonly connection: string | undefined;
  readonly kind: string;
  readonly namespace: string | undefined;
  readonly name: string;
};

/** The parts of a page are told apart by their place and not by how they run together: a name may hold the characters that another's separator would be. */
export const selectionKey = ({ plugin, connection, kind, namespace, name }: SelectionPage): string => JSON.stringify([plugin, connection ?? null, kind, namespace ?? null, name]);

/** How many pages' entries the window keeps. */
const MAX_PAGES = 256;

const chosen = new Map<string, string>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function choose(key: string, entry: string): void {
  // A page that is chosen on again is the youngest, so the oldest is the one that is forgotten.
  chosen.delete(key);
  chosen.set(key, entry);
  if (chosen.size > MAX_PAGES) {
    const oldest = chosen.keys().next();
    if (oldest.done !== true) {
      chosen.delete(oldest.value);
    }
  }

  listeners.forEach((listener) => {
    listener();
  });
}

/** The entry that was chosen for a page, or none, and the way to choose one. */
export function useSelection(key: string): readonly [string | undefined, (entry: string) => void] {
  const entry = useSyncExternalStore(subscribe, () => chosen.get(key));
  const select = useCallback((next: string) => {
    choose(key, next);
  }, [key]);
  return [entry, select];
}
