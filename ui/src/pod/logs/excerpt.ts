import { createPushLogFeed, type LogFeed } from '@omniviewdev/kit';
import type { LogLine, LogSession, LogSessionSnapshot } from '@omniviewdev/runtime/ui/v2';

// A log session as an excerpt draws it: the lines that a program wrote, and beside them how the reading went. The log engine writes its own words into the session as lines (a source failed, it was restarted). In the Logs tool they are rows
// that say so; in a few lines of a program they would read as its output, so they are left out here and the state says it instead.

/** `empty`: it was read, and the program wrote nothing. */
export type ExcerptState = 'opening' | 'lines' | 'empty' | 'denied' | 'failed';
export type Excerpt = { readonly state: ExcerptState; readonly feed: LogFeed };

/** A session that is refused says FORBIDDEN, and a source whose log is refused says denied. */
const REFUSED: readonly string[] = ['FORBIDDEN', 'denied'];
/** What the plugin ends a source with that has no container before this one (`pkg/plugin/logs/kind.go`, `reasonNoPrevious`). */
const NO_PREVIOUS = 'No previous instance';
const MOST = 1000;
/** The lines that an excerpt draws. */
const EXCERPT = 12;
const FAULT = /\b(?:panic|panicked|fatal|error|exception|traceback|uncaught|unhandled)\b/i;
/** A line inside a trace of Go, Java, Python or JavaScript: indented, empty, or a frame. */
export const FRAME = /^\s|^$|^goroutine \d|^\[signal |^created by |^exit status |^Caused by: |^\S+\([^)]*\)$/;

/** Which lines are left out, so that the last ones say what went wrong: a trace longer than the excerpt is cut at its foot. */
function footOfTrace() {
  let kept = 0;
  return ({ text }: Pick<LogLine, 'text'>) => {
    if (FRAME.test(text)) return kept > 0 && (kept += 1) > EXCERPT;
    kept = Number(FAULT.test(text));
    return false;
  };
}

export function stateOf({ state, cause, stalled, sources }: LogSessionSnapshot, wrote: boolean): ExcerptState {
  const failed = sources.find(source => source.state === 'failed'), broken = state === 'failed' || stalled !== undefined || failed !== undefined;
  if (broken && [cause?.failureClass, stalled?.failureClass, failed?.code].some(code => code !== undefined && REFUSED.includes(code))) return 'denied';
  if (wrote) return 'lines';
  if (broken || sources.some(({ message }) => message === NO_PREVIOUS)) return 'failed';
  // A container that runs and wrote nothing yet has nothing to wait for: its lines come when it writes them.
  return state === 'ended' || (sources.length > 0 && sources.every(source => source.state === 'ended' || source.state === 'removed' || (source.state === 'streaming' && source.replay !== 'replaying'))) ? 'empty' : 'opening';
}

/** The end of a log that was read before, as an excerpt draws it. */
export function feedOf(lines: readonly { readonly at: string; readonly text: string }[]): LogFeed {
  const feed = createPushLogFeed(), isLeftOut = footOfTrace();
  feed.push(lines.filter(line => !isLeftOut(line)).map(({ at, text }, index) => ({ seq: index + 1, source: '', timestamp: at, level: undefined, text })));
  feed.setState('ended');
  return feed;
}

/** Opens a session while somebody listens. What was read stays readable after it is closed. `ended`: the container writes no more, and its last trace is shown from its head. */
export function excerptOf(open: () => LogSession, ended: boolean) {
  let held: Excerpt | undefined;
  return {
    now: () => held,
    subscribe: (tell: () => void) => {
      const session = open(), feed = createPushLogFeed(), isLeftOut = ended ? footOfTrace() : () => false;
      let count = 0;
      const take = () => {
        for (let batch = session.read(MOST); ; batch = session.read(MOST)) {
          const lines = batch.lines.filter(line => line.origin !== 'system' && !isLeftOut(line)).map(line => ({ ...line, seq: count += 1 }));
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
