import { useState } from 'react';

import { isDirty, type Draft } from './draft';

// The draft of one visit to an object, held above the tab so that it survives a change of tab and a read that fails, and so that the page can say it is unsaved. The page subscribes to the dirty bit, not to each edit; the
// tab subscribes to the draft. A visit is the plugin, the connection, the page and the object: another object, or the same one in another connection, has a draft of its own.

export type DraftStore = {
  readonly read: () => Draft | undefined;
  readonly dirty: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  /** Replaces the draft; `undefined` gives it up. A draft that no change is left in is given up too. */
  readonly write: (next: Draft | undefined) => void;
};

function createStore(): DraftStore {
  const listeners = new Set<() => void>();
  let draft: Draft | undefined;
  return {
    read: () => draft,
    dirty: () => isDirty(draft),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    write: (next) => {
      if (draft === next) {
        return;
      }

      draft = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

/** The store of a visit: a new one for another identity. */
export function useDraftStore(identity: string): DraftStore {
  const [owned, setOwned] = useState(() => ({ identity, store: createStore() }));
  if (owned.identity !== identity) {
    const store = createStore();
    setOwned({ identity, store });
    return store;
  }

  return owned.store;
}
