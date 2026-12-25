import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { HostRecord, SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PodView, UsePodOptions } from '../data/usePod';

import { usePodEvidence, type PodEvidenceOptions } from './evidence';

const host = vi.hoisted(() => ({
  view: {} as Partial<PodView>, reads: [] as string[], opened: [] as object[], closed: 0,
  events: {} as Partial<SignalEvents>, listening: false,
  /** Each session that was opened, to have it say a line. */
  sessions: [] as ((text: string) => void)[],
  /** Ends each session, with a source that failed for this code where there is one. */
  ends: [] as ((code?: string) => void)[],
}));
vi.mock('../data/usePod', () => ({ usePod: ({ name }: UsePodOptions) => { host.reads.push(name); return name === '' ? { state: { kind: 'loading' }, deleted: false } : host.view; } }));
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof runtime>(),
  openLogSession: (request: object) => {
    let tell = () => undefined as void, lines: object[] = [], snapshot: object = { state: 'streaming', sources: [] };
    host.ends.push(code => { snapshot = { state: 'ended', sources: [code ? { state: 'failed', code } : { state: 'ended' }] }; tell(); });
    host.opened.push(request);
    host.sessions.push(text => { lines.push({ seq: 1, source: '', timestamp: '', text, origin: 'current' }); tell(); });
    return { subscribe: (listener: () => void) => { tell = listener; return () => undefined; }, getSnapshot: () => snapshot, read: () => { const read = lines; lines = []; return { lines: read, dropped: 0, held: 0 }; }, close: async () => { host.closed += 1; } };
  },
  useSignalEvents: ({ enabled = true }: { readonly enabled?: boolean }) => { host.listening = enabled; return { phase: enabled ? 'ready' : 'idle', events: [], incomplete: false, error: undefined, refresh: () => undefined, ...(enabled ? host.events : {}) }; },
  exactBody: ({ body }: { readonly body: unknown }) => body,
}));

const endOf = (ends: number) => ({ terminated: { exitCode: 1, finishedAt: `2026-12-23T19:10:0${ends}Z` } });
const record = (restartCount: number, more: object = {}) => ({
  addressKey: 'pod', route: { connection: 'work' }, record: { reference: { address: { id: 'web-a' }, incarnation: 'one' }, body: {
    metadata: { name: 'web-a', namespace: 'shop', uid: 'uid-a' }, spec: { containers: [{ name: 'app', image: 'web' }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'app', restartCount, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: endOf(restartCount), ...more }] },
  } },
}) as unknown as HostRecord;
const shown = (held: HostRecord | undefined, more: object = {}) => ({ record: held, state: { kind: held ? 'ready' : 'empty' }, deleted: false, ...more }) as unknown as PodView;
const asked: PodEvidenceOptions = { plugin: 'kubernetes', connection: 'work', scope: 'work', panel: undefined, namespace: 'shop', name: 'web-a', uid: 'uid-a', container: 'app', previous: true, once: false };
const read = (more: Partial<PodEvidenceOptions> = {}) => renderHook((props: PodEvidenceOptions) => usePodEvidence(props), { initialProps: { ...asked, ...more } });

beforeEach(() => { Object.assign(host, { view: shown(record(3)), reads: [], opened: [], closed: 0, events: {}, listening: false, sessions: [], ends: [] }); });

describe('what one Pod says of itself', () => {
  it('opens the end of the log of one container before its restart, and closes it with the Pod', () => {
    const { result, unmount } = read();
    expect(host.opened).toMatchObject([{ previous: true, tailBudget: 500, selection: { rules: [{ where: [{ key: 'container', values: ['app'] }] }] } }]);
    expect(result.current).toMatchObject({ state: 'there', container: 'app' });
    expect(host.listening).toBe(true);
    unmount();
    expect(host.closed).toBe(1);
  });

  it('reads the newest end once the container ended again, and not when it only runs again, and draws the lines before until the next are there', () => {
    const { result, rerender } = read();
    expect(result.current).toMatchObject({ log: undefined, logState: 'opening' });
    act(() => { host.sessions[0]!('first end'); });
    const first = result.current.log;
    expect(first).toBeDefined();
    host.view = shown(record(4, { state: { running: {} }, lastState: endOf(3) }));
    rerender(asked);
    expect(host.opened).toHaveLength(1);
    host.view = shown(record(4));
    rerender(asked);
    expect(host.opened).toHaveLength(2);
    expect(host.closed).toBe(1);
    expect(result.current).toMatchObject({ logState: 'lines' });
    expect(result.current.log).toBe(first);
    act(() => { host.sessions[1]!('second end'); });
    expect(result.current.log).not.toBe(first);
  });

  it('reads the log of a container that just crashed as the current one, and takes no line away for an empty or refused answer', () => {
    host.view = shown(record(2, { state: endOf(2), lastState: endOf(1) }));
    const { result, rerender } = read();
    expect(host.opened).toMatchObject([{ previous: undefined, follow: false }]);
    act(() => { host.sessions[0]!('panic: no database'); host.ends[0]!(); });
    const { log } = result.current;
    expect(log).toBeDefined();
    // Until the next start it is the log before the restart, and it is asked for once more: the container may have run again under the first question.
    host.view = shown(record(2, { lastState: endOf(2) }));
    rerender(asked);
    expect(host.opened.slice(1)).toMatchObject([{ previous: true }]);
    act(() => { host.ends[1]!(); });
    expect(result.current).toMatchObject({ log, logState: 'lines' });
    host.view = shown(record(3, { state: endOf(3), lastState: endOf(2) }));
    rerender(asked);
    act(() => { host.ends[2]!('FORBIDDEN'); });
    expect(result.current).toMatchObject({ log, logState: 'denied' });
  });

  it('opens no log where only the warnings are asked for', () => {
    host.events = { events: [{ id: 'a', at: 1, severity: 'warning', reason: 'Unhealthy', message: 'Refused' }] };
    host.view = shown(record(0, { state: { running: { startedAt: '2026-12-23T19:10:00Z' } }, lastState: {} }));
    const { result } = read({ quiet: true, previous: false });
    expect(host.opened).toEqual([]);
    expect(result.current).toMatchObject({ runs: '2026-12-23T19:10:00Z', warnings: [{ reason: 'Unhealthy' }] });
  });

  it('follows nothing when the run is over: the Pod, its log and its events are read once', () => {
    host.events = { events: [{ id: 'a', at: 1, severity: 'warning', reason: 'BackOff', message: 'Back-off' }, { id: 'b', at: 2, severity: 'info', reason: 'Pulled', message: 'Pulled' }] };
    const { result } = read({ once: true, previous: false });
    expect(host.reads.at(-1)).toBe('');
    expect(host.opened).toMatchObject([{ follow: false }]);
    expect(host.listening).toBe(false);
    expect(result.current.warnings.map(({ id }) => id)).toEqual(['a']);
    expect(result.current.state).toBe('there');
  });

  it.each([['is not there', shown(undefined)], ['is another one of the same name', shown({ ...record(0), record: { ...record(0).record, body: { metadata: { name: 'web-a', uid: 'uid-b' }, spec: { containers: [{ name: 'app' }] }, status: {} } } } as unknown as HostRecord)]])('says that a Pod is gone when it %s, and opens nothing of it', (_, view) => {
    host.view = view;
    for (const once of [false, true]) {
      const { result } = read({ once });
      expect(result.current).toMatchObject({ state: 'gone', log: undefined, warnings: [] });
      expect(host.listening).toBe(false);
    }
    expect(host.opened).toEqual([]);
  });

  it('opens no log of a container that never ran, and says when the events may not be read', async () => {
    host.view = shown(record(0, { state: { waiting: { reason: 'ImagePullBackOff' } }, lastState: {} }));
    host.events = { phase: 'error', error: { code: 'FORBIDDEN' } as SignalEvents['error'] };
    const { result } = read({ previous: false });
    await act(async () => undefined);
    expect(host.opened).toEqual([]);
    expect(result.current).toMatchObject({ state: 'there', log: undefined, eventsDenied: true });
  });
});
