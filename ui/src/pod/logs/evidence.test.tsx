import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { HostRecord, SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PodView, UsePodOptions } from '../data/usePod';

import { usePodEvidence, type PodEvidenceOptions } from './evidence';

const host = vi.hoisted(() => ({
  view: {} as Partial<PodView>, reads: [] as string[], opened: [] as object[], closed: 0,
  events: {} as Partial<SignalEvents>, listening: false,
}));
vi.mock('../data/usePod', () => ({ usePod: ({ name }: UsePodOptions) => { host.reads.push(name); return name === '' ? { state: { kind: 'loading' }, deleted: false } : host.view; } }));
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof runtime>(),
  openLogSession: (request: object) => { host.opened.push(request); return { close: async () => { host.closed += 1; } }; },
  useSignalEvents: ({ enabled = true }: { readonly enabled?: boolean }) => { host.listening = enabled; return { phase: enabled ? 'ready' : 'idle', events: [], incomplete: false, error: undefined, refresh: () => undefined, ...(enabled ? host.events : {}) }; },
  exactBody: ({ body }: { readonly body: unknown }) => body,
}));

const record = (restartCount: number, more: object = {}) => ({
  addressKey: 'pod', route: { connection: 'work' }, record: { reference: { address: { id: 'web-a' }, incarnation: 'one' }, body: {
    metadata: { name: 'web-a', namespace: 'shop', uid: 'uid-a' }, spec: { containers: [{ name: 'app', image: 'web' }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'app', restartCount, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1 } }, ...more }] },
  } },
}) as unknown as HostRecord;
const shown = (held: HostRecord | undefined, more: object = {}) => ({ record: held, state: { kind: held ? 'ready' : 'empty' }, deleted: false, ...more }) as unknown as PodView;
const asked: PodEvidenceOptions = { plugin: 'kubernetes', connection: 'work', scope: 'work', panel: undefined, namespace: 'shop', name: 'web-a', uid: 'uid-a', container: 'app', previous: true, once: false };
const read = (more: Partial<PodEvidenceOptions> = {}) => renderHook((props: PodEvidenceOptions) => usePodEvidence(props), { initialProps: { ...asked, ...more } });

beforeEach(() => { Object.assign(host, { view: shown(record(3)), reads: [], opened: [], closed: 0, events: {}, listening: false }); });

describe('what one Pod says of itself', () => {
  it('opens the end of the log of one container before its restart, and closes it with the Pod', () => {
    const { result, unmount } = read();
    expect(host.opened).toMatchObject([{ previous: true, tailBudget: 50, selection: { rules: [{ where: [{ key: 'container', values: ['app'] }] }] } }]);
    expect(result.current).toMatchObject({ state: 'there', container: 'app' });
    expect(host.listening).toBe(true);
    unmount();
    expect(host.closed).toBe(1);
  });

  it('reads the newest end again after another restart, and not for any other change of the Pod', () => {
    const { rerender } = read();
    host.view = shown(record(3, { ready: false }));
    rerender(asked);
    expect(host.opened).toHaveLength(1);
    host.view = shown(record(4));
    rerender(asked);
    expect(host.opened).toHaveLength(2);
    expect(host.closed).toBe(1);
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
