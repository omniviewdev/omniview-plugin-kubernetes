import { useState } from 'react';

import { isDirty, type Draft } from './draft';
import type { Failure } from './save';

// The draft of one visit to an object, held above the tab so that it survives a change of tab and a read that fails, and so that the page can say it is unsaved. The page subscribes to the dirty bit, not to each edit; the
// tab subscribes to the draft. A visit is the plugin, the connection, the page and the object: another object, or the same one in another connection, has a draft of its own.

export type DraftStore = {
  readonly read: () => Draft | undefined;
  readonly dirty: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  /** Replaces the draft; `undefined` gives it up. */
  readonly write: (next: Draft | undefined) => void;
  /** What the last Save of this visit came to. It is kept here, not in the tab, so that a tab that is left neither ends a save nor forgets it. */
  readonly readSave: () => SaveState | undefined;
  readonly writeSave: (next: SaveState | undefined) => void;
};

export type SaveState =
  | { readonly kind: 'saving' }
  | { readonly kind: 'saved' }
  /** The object was deleted or made again under its name, and the draft went with it. */
  | { readonly kind: 'retired' }
  | { readonly kind: 'conflict'; readonly keys: number }
  | { readonly kind: 'failed'; readonly failure: Failure };

/** A store with no draft. */
export function createDraftStore(): DraftStore {
  const listeners = new Set<() => void>();
  let draft: Draft | undefined;
  let save: SaveState | undefined;
  const publish = () => {
    for (const listener of listeners) {
      listener();
    }
  };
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
      publish();
    },
    readSave: () => save,
    writeSave: (next) => {
      if (save === next) {
        return;
      }

      save = next;
      publish();
    },
  };
}

/** The store of a visit: a new one for another identity. */
export function useDraftStore(identity: string): DraftStore {
  const [owned, setOwned] = useState(() => ({ identity, store: createDraftStore() }));
  if (owned.identity !== identity) {
    const store = createDraftStore();
    setOwned({ identity, store });
    return store;
  }

  return owned.store;
}
