import { useEffect, useRef } from 'react';

// What a graph binding that the host does not follow does about the page's own reasons to read again. A binding the host follows (`freshness: 'live'`) tells its new answers by itself. One it does not follow (a browser window, and the host's own limits on what a watch
// names) answers once and keeps that answer: this reads it again, asking the host (which declines a read of the same upstream more than once in 5 s), when the person presses the page's Refresh and when the object it is rooted at has a new revision under the same
// identity (a Service whose selector was edited). Nothing here is a timer.

export type SnapshotRefresh = {
  /** The host's `refresh` of the binding. */
  readonly refresh: () => Promise<void>;
  /** The host keeps the answer current: nothing here reads. */
  readonly followed: boolean;
  /** The revision of the object the binding is rooted at, which changes when the object does under one identity. */
  readonly revision: string | undefined;
  /** The page's subscription to its Refresh (`KindSectionsInput.onRefresh`). */
  readonly onRefresh: ((listener: () => void) => () => void) | undefined;
};

export function useSnapshotRefresh({ refresh, followed, revision, onRefresh }: SnapshotRefresh): void {
  const last = useRef(revision);
  useEffect(() => {
    if (last.current === revision) {
      return;
    }

    last.current = revision;
    if (!followed) {
      refresh().catch(() => undefined);
    }
  }, [revision, followed, refresh]);

  useEffect(() => {
    if (followed || onRefresh === undefined) {
      return undefined;
    }

    return onRefresh(() => {
      refresh().catch(() => undefined);
    });
  }, [followed, onRefresh, refresh]);
}
