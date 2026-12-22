import type { ResourceRecord, Value } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useState } from 'react';

import type { SaveState } from './save';
import type { CheckResult } from './source';

export type ResourceDraft = {
  readonly baseline: ResourceRecord;
  readonly original: string;
  readonly text: string;
  readonly check?: CheckResult;
  /** By JSON Pointer, the live value the person was shown when they kept their own over it. */
  readonly accepted?: ReadonlyMap<string, Value | undefined>;
};

export type DraftStore = {
  readonly read: () => ResourceDraft | undefined;
  readonly dirty: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly write: (next: ResourceDraft | undefined) => void;
  /** What the last Save of this visit came to. It is kept here, not in the editor, so that a section switch cannot send a second apply. */
  readonly readSave: () => SaveState | undefined;
  readonly writeSave: (next: SaveState | undefined) => void;
  /** Counts the times the editor's text was replaced from outside: each gets a fresh model, so that Undo cannot bring back what was there. */
  readonly readEpoch: () => number;
  readonly renew: () => void;
};

export function createDraftStore(): DraftStore {
  const listeners = new Set<() => void>();
  let draft: ResourceDraft | undefined;
  let save: SaveState | undefined;
  let epoch = 0;
  const publish = () => {
    for (const listener of listeners) listener();
  };
  return {
    read: () => draft,
    dirty: () => draft !== undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    write: (next) => {
      if (draft === next) return;
      draft = next;
      publish();
    },
    readSave: () => save,
    writeSave: (next) => {
      if (save === next) return;
      save = next;
      publish();
    },
    readEpoch: () => epoch,
    renew: () => {
      epoch += 1;
      publish();
    },
  };
}

/** Keep draft text above the in-page tabs. The page subscribes only to the dirty bit, not each edit. */
export function useResourceDraft(identity: string): DraftStore {
  const [owned, setOwned] = useState(() => ({ identity, store: createDraftStore() }));
  // A save still on its way is stopped when the page closes or turns to another object: the host withdraws its question.
  useEffect(() => () => {
    const save = owned.store.readSave();
    if (save?.kind === 'pending') save.cancel();
  }, [owned]);
  if (owned.identity !== identity) {
    const store = createDraftStore();
    setOwned({ identity, store });
    return store;
  }
  return owned.store;
}
