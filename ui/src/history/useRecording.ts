import { isCancelledError, type HistoryHostV1, type HistoryInfoV1 } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useState } from 'react';

import { follow, recordingChanged } from './follow';

/** What the host said of the connection's history: not yet, that it could not say, or what it records. */
export type Recording = { readonly kind: 'reading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly info: HistoryInfoV1 };

const READING = { kind: 'reading' } as const satisfies Recording;

/**
 * Reads what the host records of the connection when the handle is first held, and again when the host says that what it records changed (`recording`: the connection connected or stopped, recording went on or off, a kind began to record or was
 * interrupted, the history was cleared): a kind that was starting is recording the moment the host says so, with no reload of the page and no timer. Never two reads are in flight, however many changes come while one is; and the read, and what listens
 * for the next, end when the page goes. Without a handle (a window with no history, or a connection that is not recorded) it reads nothing and is never ready: a page offers a tab on `ready` and on nothing else. An answer that is held stays held while
 * the next is read, and when that read fails: a tab does not go away because one question to the host did not come back. A first read that fails is `failed`, and is made again by the next change, which the host also tells once when it grants the interest.
 */
export function useRecording(history: HistoryHostV1 | undefined): Recording {
  const [held, setHeld] = useState<{ readonly history: HistoryHostV1; readonly recording: Recording } | undefined>(undefined);
  useEffect(() => {
    if (history === undefined) {
      return undefined;
    }

    let answered = false;
    return follow(
      history,
      async (signal) =>
        history.info({ signal }).then(
          (info) => {
            if (signal.aborted) {
              return;
            }

            answered = true;
            setHeld({ history, recording: { kind: 'ready', info } });
          },
          (error: unknown) => {
            if (signal.aborted || isCancelledError(error)) {
              return;
            }

            if (!answered) {
              setHeld({ history, recording: { kind: 'failed' } });
            }
          },
        ),
      { when: recordingChanged },
    );
  }, [history]);

  return history === undefined || held?.history !== history ? READING : held.recording;
}
