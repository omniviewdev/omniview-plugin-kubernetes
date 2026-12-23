import { isCancelledError, type GraphPageInfo } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useState } from 'react';

import { useFollowedRead, useMoves, type PageGraph } from './pageGraph';

/** What the host said of the connection's history: not yet, that it could not say, or what it records. */
export type Recording = { readonly kind: 'reading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly info: GraphPageInfo };

const READING = { kind: 'reading' } as const satisfies Recording;

/**
 * Reads what the host records of the connection when the graph is first held, and again when the followed `info` moves (the connection connected or stopped, recording went on or off, a kind began to record or was interrupted, the history was
 * cleared): a kind that was starting is recording the moment the host says so, with no reload of the page and no timer. Never two reads are in flight; the read, and what follows the connection, end when the page goes. Without a graph it reads nothing and
 * is never ready: a page offers a tab on `ready` and on nothing else. An answer that is held stays held while the next is read, and when that read fails. A first read that fails is `failed`, and is made again by the next move.
 */
export function useRecording(graph: PageGraph | undefined): Recording {
  const [held, setHeld] = useState<{ readonly graph: PageGraph; readonly recording: Recording } | undefined>(undefined);
  const read = useCallback(
    async (signal: AbortSignal) => {
      if (graph === undefined) {
        return;
      }

      await graph.host.info({ pluginID: graph.pluginID, route: graph.route }, { signal }).then(
        (info) => {
          if (!signal.aborted) {
            setHeld({ graph, recording: { kind: 'ready', info } });
          }
        },
        (error: unknown) => {
          if (!signal.aborted && !isCancelledError(error)) {
            setHeld((current) => (current?.graph === graph && current.recording.kind === 'ready' ? current : { graph, recording: { kind: 'failed' } }));
          }
        },
      );
    },
    [graph],
  );
  const moves = useMoves(graph);
  // Read at every move, live or not: the host marks its `info` as not live to say that recording is off, is being cleared, or that the history cannot be read.
  useFollowedRead(graph === undefined ? undefined : read, moves.recording, true);

  return graph === undefined || held?.graph !== graph ? READING : held.recording;
}
