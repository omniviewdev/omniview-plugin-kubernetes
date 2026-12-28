import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react';

import type { ReleaseBinding } from './releases';

// Which lists of releases with their health this window reads at the moment, by the question that a person asked. What is not on screen joins such a read, and never begins one.

const held = new Map<string, { readonly by: symbol; readonly binding: ReleaseBinding }[]>();
const listeners = new Set<() => void>();
const keyOf = (asked: ReleaseBinding | undefined) => JSON.stringify(asked) ?? '';
const tell = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Says for as long as the caller is on screen that `asked` is read here, and by which binding it is answered: a narrower one where the first was refused. */
export function useHolding(asked: ReleaseBinding | undefined, binding: ReleaseBinding | undefined) {
  useLayoutEffect(() => {
    if (!asked || !binding) return;
    const key = keyOf(asked), by = Symbol(key);
    held.set(key, [...held.get(key) ?? [], { by, binding }]);
    tell();
    return () => {
      const others = (held.get(key) ?? []).filter(item => item.by !== by);
      if (others.length) held.set(key, others); else held.delete(key);
      tell();
    };
  }, [asked, binding]);
}

/** The binding that answers `asked` elsewhere in the window. Undefined: nobody reads it. */
export function useHeld(asked: ReleaseBinding | undefined): ReleaseBinding | undefined {
  return useSyncExternalStore(subscribe, useCallback(() => held.get(keyOf(asked))?.at(-1)?.binding, [asked]));
}
