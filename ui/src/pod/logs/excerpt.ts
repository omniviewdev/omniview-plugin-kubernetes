import { createPushLogFeed, type LogFeed } from '@omniviewdev/kit';
import type { LogSession, LogSessionSnapshot } from '@omniviewdev/runtime/ui/v2';

// A log session as an excerpt draws it: the lines that a program wrote, and beside them how the reading went. The log engine writes its own words into the session as lines (a source failed, it was restarted). In the Logs tool they are rows
// that say so; in a few lines of a program they would read as its output, so they are left out here and the state says it instead.

/** `empty`: it was read, and the program wrote nothing. */
export type ExcerptState = 'opening' | 'lines' | 'empty' | 'denied' | 'failed';
export type Excerpt = { readonly state: ExcerptState; readonly feed: LogFeed };

const REFUSED: readonly string[] = ['FORBIDDEN', 'UNAUTHORIZED'];
/** What the plugin ends a source with that has no container before this one (`pkg/plugin/logs/kind.go`, `reasonNoPrevious`). */
const NO_PREVIOUS = 'No previous instance';
const MOST = 1000;

function stateOf({ state, cause, stalled, sources }: LogSessionSnapshot, wrote: boolean): ExcerptState {
  const failed = sources.find(source => source.state === 'failed'), broken = state === 'failed' || stalled !== undefined || failed !== undefined;
  if (broken && [cause?.failureClass, stalled?.failureClass, failed?.code].some(code => code !== undefined && REFUSED.includes(code))) return 'denied';
  if (wrote) return 'lines';
  if (broken || sources.some(({ message }) => message === NO_PREVIOUS)) return 'failed';
  return state === 'ended' || (sources.length > 0 && sources.every(source => source.state === 'ended' || source.state === 'removed')) ? 'empty' : 'opening';
}

/** Opens a session while somebody listens. What was read stays readable after it is closed. */
export function excerptOf(open: () => LogSession) {
  let held: Excerpt | undefined;
  return {
    now: () => held,
    subscribe: (tell: () => void) => {
      const session = open(), feed = createPushLogFeed();
      let count = 0;
      const take = () => {
        for (let batch = session.read(MOST); ; batch = session.read(MOST)) {
          const lines = batch.lines.filter(({ origin }) => origin !== 'system').map(line => ({ ...line, seq: count += 1 }));
          if (lines.length) feed.push(lines);
          if (batch.held === 0) break;
        }
        const snapshot = session.getSnapshot(), state = stateOf(snapshot, count > 0);
        if (snapshot.state === 'ended' || snapshot.state === 'failed') feed.setState('ended');
        if (held?.state !== state) { held = { state, feed }; tell(); }
      };
      const leave = session.subscribe(take);
      take();
      return () => { leave(); held = undefined; void session.close().catch(() => undefined); };
    },
  };
}
