import type { LogLine, LogSession, LogSessionSnapshot, LogSessionSource } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it, vi } from 'vitest';

import { excerptOf } from './excerpt';

const source = (state: LogSessionSource['state'], more: Partial<LogSessionSource> = {}) => ({ id: 'web-a/app', label: 'web-a/app', labels: {}, state, replay: 'unknown', selected: true, pinned: false, ...more }) satisfies LogSessionSource;
/** A session that a test drives. */
function session() {
  let snapshot = { state: 'starting', sources: [] } as unknown as LogSessionSnapshot, held: LogLine[] = [], tell = () => undefined as void, seq = 0;
  const close = vi.fn(async () => undefined);
  const made = { subscribe: (listener: () => void) => { tell = listener; return () => { tell = () => undefined; }; }, getSnapshot: () => snapshot, read: (most: number) => { const lines = held.slice(0, most); held = held.slice(most); return { lines, dropped: 0, held: held.length }; }, close } as unknown as LogSession;
  return {
    made, close,
    says: (next: Partial<LogSessionSnapshot>, ...lines: readonly (readonly [string, LogLine['origin']])[]) => {
      snapshot = { ...snapshot, ...next };
      held.push(...lines.map(([text, origin]) => ({ seq: seq += 1, source: 'web-a/app', timestamp: '2026-12-23T19:10:10Z', text, origin, level: undefined, replay: false })));
      tell();
    },
  };
}
function open() {
  const from = session(), excerpt = excerptOf(() => from.made), told = vi.fn(), leave = excerpt.subscribe(told);
  return { ...from, excerpt, told, leave, texts: () => excerpt.now()!.feed.read(100).lines.map(({ text }) => text) };
}

describe('the log that an excerpt draws', () => {
  it('has the lines of the program and none of the log engine', () => {
    const { says, excerpt, texts } = open();
    expect(excerpt.now()?.state).toBe('opening');
    says({ state: 'streaming', sources: [source('streaming')] }, ['starting', 'previous'], ['restarted', 'system'], ['cannot start', 'current']);
    expect(excerpt.now()?.state).toBe('lines');
    expect(texts()).toEqual(['starting', 'cannot start']);
  });

  it.each([
    ['denied', { sources: [source('failed', { code: 'FORBIDDEN' })] }], ['denied', { stalled: { failureClass: 'UNAUTHORIZED', failed: 1, message: 'Refused' } }], ['denied', { state: 'failed', cause: { stage: 'create', message: 'Refused', failureClass: 'FORBIDDEN' } }],
    ['failed', { sources: [source('failed', { code: 'UNAVAILABLE' })] }], ['failed', { state: 'failed', cause: { stage: 'session', message: 'Lost' } }], ['failed', { state: 'ended', sources: [source('ended', { message: 'No previous instance' })] }],
    ['empty', { state: 'ended', sources: [source('ended')] }],
  ] as const)('is %s, and no line says so', (state, snapshot) => {
    const { says, excerpt, texts } = open();
    says(snapshot, ['failed: FORBIDDEN: Access to the logs of the source was denied.', 'system']);
    expect(excerpt.now()?.state).toBe(state);
    expect(texts()).toEqual([]);
  });

  it('keeps the lines that it has when the reading breaks off, and lets go of them when the right is taken away', () => {
    const { says, excerpt } = open();
    says({ state: 'streaming' }, ['starting', 'current']);
    says({ sources: [source('failed', { code: 'UNAVAILABLE' })] });
    expect(excerpt.now()?.state).toBe('lines');
    says({ sources: [source('failed', { code: 'FORBIDDEN' })] });
    expect(excerpt.now()?.state).toBe('denied');
  });

  it('tells of a change of its state and not of each line, and closes the session once', () => {
    const { says, told, leave, close } = open();
    told.mockClear();
    for (let n = 0; n < 5; n += 1) says({ state: 'streaming' }, [`line ${n}`, 'current']);
    expect(told).toHaveBeenCalledTimes(1);
    leave();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
