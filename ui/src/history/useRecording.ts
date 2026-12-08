import { isCancelledError, type HistoryHostV1, type HistoryInfoV1 } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useState } from 'react';

/** What the host said of the connection's history: not yet, that it could not say, or what it records. */
export type Recording = { readonly kind: 'reading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly info: HistoryInfoV1 };

const READING = { kind: 'reading' } as const satisfies Recording;

/** How long after an answer the host is asked again: a kind that was starting is recording a minute later, and a person who stopped or started recording it is seen to have, with no reload of the page. */
export const REREAD_MS = 60_000;

/**
 * Reads what the host records of the connection when the handle is first held, and again {@link REREAD_MS} after each answer settles, so that never two reads are in flight; and ends the read, and the wait for the next, when the page goes. Without a
 * handle (a window with no history, or a connection that is not recorded) it reads nothing and is never ready: a page offers a tab on `ready` and on nothing else. An answer that is held stays held while the next is read, and when that read
 * fails: a tab does not go away because one question to the host did not come back. A first read that fails is `failed`.
 */
export function useRecording(history: HistoryHostV1 | undefined): Recording {
  const [held, setHeld] = useState<{ readonly history: HistoryHostV1; readonly recording: Recording } | undefined>(undefined);
  useEffect(() => {
    if (history === undefined) {
      return undefined;
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let answered = false;
    const read = (): void => {
      history.info({ signal: controller.signal }).then(
        (info) => {
          if (controller.signal.aborted) {
            return;
          }

          answered = true;
          setHeld({ history, recording: { kind: 'ready', info } });
          timer = setTimeout(read, REREAD_MS);
        },
        (error: unknown) => {
          if (controller.signal.aborted || isCancelledError(error)) {
            return;
          }

          if (!answered) {
            setHeld({ history, recording: { kind: 'failed' } });
          }

          timer = setTimeout(read, REREAD_MS);
        },
      );
    };
    read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [history]);

  return history === undefined || held?.history !== history ? READING : held.recording;
}
