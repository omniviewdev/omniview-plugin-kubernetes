import { useCallback, useRef } from 'react';

/**
 * The page's Refresh, which is heard by the sections that read the backend: it tells each listener that Refresh was pressed, and then refreshes what the page holds. A section whose read nothing follows (the quotas of a Namespace) subscribes
 * with `onRefresh` and asks the host to read it again, so that Refresh refreshes the whole page and not only the object's collection. Nothing here keeps a timer or reads: a listener is called when Refresh is pressed, and for no other reason.
 */
export function useRefreshes(refresh: () => Promise<void>): { readonly onRefresh: (listener: () => void | Promise<void>) => () => void; readonly refresh: () => Promise<void> } {
  const listeners = useRef(new Set<() => void | Promise<void>>());
  const onRefresh = useCallback((listener: () => void | Promise<void>) => {
    const held = listeners.current;
    held.add(listener);
    return () => {
      held.delete(listener);
    };
  }, []);
  // Every listener is told, then the page reads what it holds, and the refresh is done only when each card's own read is: a card whose read is pending keeps it pending, and one that failed makes it a failure (the page's own refusal first).
  const refreshAll = useCallback(async () => {
    const cards = [...listeners.current].map((listener) => {
      try {
        return Promise.resolve(listener());
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    const [page, ...rest] = await Promise.allSettled([refresh(), ...cards]);
    const failed = [page, ...rest].find((outcome) => outcome?.status === 'rejected');
    if (failed?.status === 'rejected') {
      throw failed.reason;
    }
  }, [refresh]);
  return { onRefresh, refresh: refreshAll };
}
