import type { HistoryChangeV1, HistoryHostV1 } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useState } from 'react';

// How the tabs follow the history: a tab reads what it shows when it is shown, and again when the host tells it that the history changed, and on no other cause. No timer reads the history, and none waits to read it again. The host tells a page
// through the handle (`onChange`) at most once for each turn of the event loop, never while the document is hidden, once when it grants the interest of the page and once when the page is shown again, so a page that reads again on every call it is
// given reads once for a tab it comes back to. What is here is the rule the host's own Graph page follows with those calls: one read in flight for each part of a page and one more for the signals that came while it was in flight, however many,
// and none while the host says the page is not told of changes (`onLive`).

/** What asks a page to read what a read of the history returns again: a change in the history, and a change in what the host records of the connection (which decides what a read answers). `record`, the person's choices about older details, asks nothing of a view. */
export const dataChanged = (change: HistoryChangeV1): boolean => change.data || change.recording;

/** What asks for what the host records of the connection (`info`) again. */
export const recordingChanged = (change: HistoryChangeV1): boolean => change.recording;

export type Following = {
  /** Which changes ask for a new read. Default: {@link dataChanged}. */
  readonly when?: ((change: HistoryChangeV1) => boolean) | undefined;
  /** Whether a change asks for a new read now: a part of a page that shows a time in the past, or has more pages loaded than a read holds, is left as it is. Default: always. */
  readonly again?: (() => boolean) | undefined;
};

/**
 * One read that follows the history. `read` is made once now, whatever the host says of the page (the first read of what is shown is never held back), and again when the host tells of a change that `when` names: at once when none is in flight and the
 * page is told of changes, and else once when the one in flight is over (however many changes came while it was) or once the host says the page is told again. A read that failed is made again by the next change and by nothing else. `read` answers when
 * it is over, however it came to be (it says what came of it itself); it is given the signal that ends it. Answers the function that stops it all: it ends the read in flight and lets go of the host's calls.
 */
export function follow(history: HistoryHostV1, read: (signal: AbortSignal) => Promise<unknown>, { when = dataChanged, again = () => true }: Following = {}): () => void {
  let live = false;
  let busy = false;
  let owed = false;
  let stopped = false;
  let current: AbortController | undefined;

  const start = (): void => {
    owed = false;
    busy = true;
    const mine = new AbortController();
    current = mine;
    const over = (): void => {
      if (stopped || current !== mine) {
        return;
      }

      busy = false;
      current = undefined;
      if (owed && live && again()) {
        start();
      }
    };

    read(mine.signal).then(over, over);
  };

  const stopChange = history.onChange((change) => {
    if (!when(change) || !again()) {
      return;
    }

    owed = true;
    if (!busy && live) {
      start();
    }
  });
  // The host says it again, and tells the page once of everything when it does: nothing is read for that here, which would be a second read.
  const stopLive = history.onLive((told) => {
    live = told;
    if (live && owed && !busy && again()) {
      start();
    }
  });
  start();
  return () => {
    stopped = true;
    stopChange();
    stopLive();
    current?.abort();
  };
}

/** Whether the host tells the page of changes of the history now. False until it has granted what the page follows with. A page that is not told draws the kit's stale mark: what it shows may be out of date. */
export function useLive(history: HistoryHostV1): boolean {
  const [live, setLive] = useState(false);
  useEffect(() => history.onLive(setLive), [history]);
  return live;
}

/**
 * Whether a handle tells a page when the history changed. The handle is the host's, and the history is a feature of it that is not published: a build that gives a plugin the handle and does not have the calls that tell it (`onChange`, `onLive`) is one of
 * the development builds from before them. The tabs follow the history by these calls and by no other, so for such a handle they are not offered: there is no timer to fall back on.
 */
export function followsChanges(history: HistoryHostV1 | undefined): history is HistoryHostV1 {
  const named: Partial<HistoryHostV1> | undefined = history;
  return named !== undefined && typeof named.onChange === 'function' && typeof named.onLive === 'function';
}
