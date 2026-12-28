import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useBinding, type GraphHostV1, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useRef } from 'react';

// The graph of the connection a page is read in, and how a part of the page follows it. A part reads through `ctx.graph` when it is shown, and again when the host's followed reads of the connection (`useBinding`: `info`, and `changes` of the object
// it is about) say something moved, and on no other cause: no timer reads the graph. One read is in flight for each part and one more for what moved while it was, and none is made while the bindings are not live.

/** The graph of one connection of the plugin. */
export type PageGraph = {
  readonly host: GraphHostV1;
  readonly pluginID: string;
  readonly route: { readonly connection: string };
};

/** The graph of the connection a page is read in: nothing on a host that has none, and until the page knows its connection. */
export function usePageGraph(context: ContextV1, connection: string | undefined = context.route.connection): PageGraph | undefined {
  const { graph, plugin } = context;
  return useMemo(() => (graph === undefined || connection === undefined || connection === '' ? undefined : { host: graph, pluginID: plugin, route: { connection } }), [graph, plugin, connection]);
}

/** How many times the followed reads moved, and whether the host keeps them current. */
export type Moves = {
  /** What the history holds around the object changed. */
  readonly data: number;
  /** What the host records of the connection changed. */
  readonly recording: number;
  /** What of the recording takes away what was read when it changes: whether there is history, and whether it is being or was cleared. Nothing until the host has answered. */
  readonly recorded: string | undefined;
  readonly live: boolean;
};

/** How many steps around the object a change is followed when a part does not say. */
const STEPS = 2;

/**
 * Follows the info of the connection and, when `reference` is given, the changes around that object: `up` and `down` steps, as far as the part reads. That one moved is what is used, and of `info` what it says is recorded. A view of the changes that the
 * host does not follow hears nothing, so it is asked for again when what the host records moves (a history that can be read again, a kind that began to record).
 */
export function useMoves(graph: PageGraph | undefined, reference?: ResourceReference, up = STEPS, down = STEPS): Moves {
  const info = useBinding(graph === undefined ? undefined : { source: 'graph', read: 'info', request: { pluginID: graph.pluginID, route: graph.route } });
  const changes = useBinding(
    graph === undefined || reference === undefined ? undefined : { source: 'graph', read: 'changes', request: { target: { pluginID: graph.pluginID, route: graph.route, reference }, up, down, limit: 1 } },
  );
  const followed = reference === undefined ? info : changes;
  const live = followed.state.phase === 'ready' && followed.state.freshness === 'live';
  const unfollowed = reference !== undefined && !live && changes.state.phase !== 'idle' && changes.state.phase !== 'loading';
  const asked = useRef(info.generation);
  const { refresh } = changes;
  useEffect(() => {
    if (asked.current !== info.generation) {
      asked.current = info.generation;
      if (unfollowed) {
        void refresh();
      }
    }
  }, [info.generation, unfollowed, refresh]);

  const known = info.data;
  const recorded = known === undefined ? undefined : [known.available, known.recording?.cleared ?? '', known.recording?.clearing === true].join(' ');
  return { data: changes.generation, recording: info.generation, recorded, live };
}

/**
 * One read that follows the graph. `read` is made once when it is first given (give the same function for the same question), and again when `moves` moves: at once when none is in flight and the reads are live, else once when the one in flight is over or
 * the reads are live again. Another `attempt` asks the same question again (a person's Retry). A move while `again` answers no asks nothing: a part that shows a time in the past, or more pages than a read holds, is left as it is. The signal ends the read in flight when the part goes or asks another question.
 */
export function useFollowedRead(read: ((signal: AbortSignal) => Promise<unknown>) | undefined, moves: number, live: boolean, again: () => boolean = () => true, attempt = 0): void {
  const state = useRef({ live, again, seen: moves, owed: false });
  const drain = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    state.current.live = live;
    state.current.again = again;
  });

  useEffect(() => {
    if (read === undefined) {
      return undefined;
    }

    const controller = new AbortController();
    let busy = false;
    const start = (): void => {
      busy = true;
      state.current.owed = false;
      const over = (): void => {
        busy = false;
        next();
      };

      read(controller.signal).then(over, over);
    };

    function next(): void {
      if (!controller.signal.aborted && !busy && state.current.owed && state.current.live && state.current.again()) {
        start();
      }
    }

    drain.current = next;
    start();
    return () => {
      controller.abort();
      drain.current = undefined;
    };
  }, [read, attempt]);

  useEffect(() => {
    if (state.current.seen !== moves) {
      state.current.seen = moves;
      state.current.owed = state.current.owed || state.current.again();
    }

    drain.current?.();
  }, [moves, live]);
}
