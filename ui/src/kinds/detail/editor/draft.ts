import type { ResourceRecord } from '@omniviewdev/runtime/ui/v1';
import { useState } from 'react';

import type { ResourceChangeReviewResultV1 } from '../../../contract/v1';

import type { CheckResult } from './source';

export type ResourceDraft = {
  readonly baseline: ResourceRecord;
  readonly original: string;
  readonly text: string;
  readonly check?: CheckResult;
  readonly review?: Exclude<ResourceChangeReviewResultV1, 'cancelled'> | undefined;
};

export type DraftStore = {
  readonly read: () => ResourceDraft | undefined;
  readonly dirty: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly write: (next: ResourceDraft | undefined) => void;
};

function createDraftStore(): DraftStore {
  const listeners = new Set<() => void>();
  let draft: ResourceDraft | undefined;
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
      for (const listener of listeners) listener();
    },
  };
}

/** Keep draft text above the in-page tabs. The page subscribes only to the dirty bit, not each edit. */
export function useResourceDraft(identity: string): DraftStore {
  const [owned, setOwned] = useState(() => ({ identity, store: createDraftStore() }));
  if (owned.identity !== identity) {
    const store = createDraftStore();
    setOwned({ identity, store });
    return store;
  }
  return owned.store;
}
