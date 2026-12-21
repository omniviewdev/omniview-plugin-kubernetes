import { useCallback, useRef } from 'react';

/**
 * The page's Refresh, which is heard by the sections that read the backend: it tells each listener that Refresh was pressed, and then refreshes what the page holds. A section whose read nothing follows (the quotas of a Namespace) subscribes
 * with `onRefresh` and asks the host to read it again, so that Refresh refreshes the whole page and not only the object's collection. Nothing here keeps a timer or reads: a listener is called when Refresh is pressed, and for no other reason.
 */
export function useRefreshes(refresh: () => Promise<void>): { readonly onRefresh: (listener: () => void) => () => void; readonly refresh: () => Promise<void> } {
  const listeners = useRef(new Set<() => void>());
  const onRefresh = useCallback((listener: () => void) => {
    const held = listeners.current;
    held.add(listener);
    return () => {
      held.delete(listener);
    };
  }, []);
  const refreshAll = useCallback(async () => {
    for (const listener of [...listeners.current]) {
      listener();
    }

    await refresh();
  }, [refresh]);
  return { onRefresh, refresh: refreshAll };
}
