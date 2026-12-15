import type { HostRecord, ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { useBackendRead, type BackendReader } from './useBackendRead';
import * as frame from './usePermissionFrame';

vi.mock('./usePermissionFrame', async (importActual) => ({ ...(await importActual<typeof frame>()), usePermissionMetadata: vi.fn() }));
const metadata = vi.mocked(frame.usePermissionMetadata);

type Answer = { readonly watchRevision: string; readonly names: readonly string[] };
const answer = (revision: string, ...names: string[]): Answer => ({ watchRevision: revision, names });
const same = (a: Answer, b: Answer) => JSON.stringify(a) === JSON.stringify(b);
const target = { targetId: 'target-1', catalogRevision: 'one' } as ResolvedResourceTarget;

function record(name = 'runner', uid = 'uid-1', version = '5'): HostRecord {
  const host = hostRecord({ metadata: { name, namespace: 'team' } }, `row:${name}`, 'k8s:/serviceaccounts');
  host.record.reference.incarnation = uid;
  host.record.sourceRevision = version;
  return host;
}

const appError = (code: string, status: number) => Object.assign(new Error(code), { type: 'omniview:resource/error', status, code, title: code, detail: code });

const watching = (watchRevision: string | undefined, unavailable = false) => metadata.mockReturnValue({ generation: 'g', inventory: 'i', watchRevision, unavailable });

type Props = { shown: HostRecord | undefined; record: HostRecord | undefined; target: ResolvedResourceTarget | undefined };
const mount = (load: BackendReader<Answer>, first: Props) => renderHook((props: Props) => useBackendRead('kubernetes', props.shown, props.record, props.target, load, same), { initialProps: first });
const bound = (host: HostRecord): Props => ({ shown: host, record: host, target });

beforeEach(() => {
  watching(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('a backend read kept current by the backend\'s revision', () => {
  it('reads the object the page can name, with its version, and says nothing before the answer', async () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1', 'a'));
    const host = record();
    const { result } = mount(load, bound(host));
    expect(result.current.read).toEqual({ kind: 'loading' });
    await waitFor(() => { expect(result.current.read).toEqual({ kind: 'ready', value: answer('1:1', 'a') }); });
    expect(load).toHaveBeenCalledExactlyOnceWith(host.route, host.record.reference, '5', expect.any(AbortSignal));
  });

  it('reads nothing while the page cannot name the object\'s current version', () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1'));
    mount(load, { shown: record(), record: undefined, target: undefined });
    expect(load).not.toHaveBeenCalled();
    expect(metadata).toHaveBeenLastCalledWith('kubernetes', 'kind-test', true, true);
  });

  it('reads again when the connection\'s revision is newer than the answer, and again for each newer one, and for no other cause', async () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer(`1:${load.mock.calls.length}`, `read-${load.mock.calls.length}`));
    const { result, rerender } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read.kind).toBe('ready'); });
    expect(load).toHaveBeenCalledTimes(1);

    // The fact the first answer already covers, or an older one, asks nothing.
    watching('1:1');
    rerender(bound(record()));
    watching('1:0');
    rerender(bound(record()));
    expect(load).toHaveBeenCalledTimes(1);

    watching('1:3');
    rerender(bound(record()));
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2); });
    await waitFor(() => { expect(result.current.read).toEqual({ kind: 'ready', value: answer('1:2', 'read-2') }); });
    // The second answer is older than the fact (the fact ran ahead of the read): it asks nothing more, so the read cannot loop.
    expect(load).toHaveBeenCalledTimes(2);

    watching('1:9');
    rerender(bound(record()));
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(3); });
  });

  it('reads again when the revision begins a new epoch', async () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:4'));
    const { result, rerender } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read.kind).toBe('ready'); });
    watching('2:0');
    rerender(bound(record()));
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2); });
  });

  it('keeps the answer it had when the next one says the same', async () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1', 'a'));
    const { result, rerender } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read.kind).toBe('ready'); });
    const held = result.current.read;
    load.mockResolvedValueOnce(answer('1:1', 'a'));
    watching('1:2');
    rerender(bound(record()));
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2); });
    expect(result.current.read).toBe(held);
  });

  it('reads the new version of an object that changed, and keeps drawing the last answer meanwhile', async () => {
    let release: (value: Answer) => void = () => undefined;
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1', 'a'));
    const { result, rerender } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read.kind).toBe('ready'); });
    load.mockReturnValueOnce(new Promise<Answer>((resolve) => { release = resolve; }));
    const next = record('runner', 'uid-1', '6');
    rerender({ shown: next, record: undefined, target: undefined });
    expect(result.current.read).toMatchObject({ kind: 'ready' });
    rerender(bound(next));
    await waitFor(() => { expect(load).toHaveBeenLastCalledWith(next.route, next.record.reference, '6', expect.any(AbortSignal)); });
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { names: ['a'] } });
    await act(async () => { release(answer('1:2', 'b')); await Promise.resolve(); });
    await waitFor(() => { expect(result.current.read).toMatchObject({ kind: 'ready', value: { names: ['b'] } }); });
  });

  it('has no answer for another object', async () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1', 'a'));
    const { result, rerender } = mount(load, bound(record('runner')));
    await waitFor(() => { expect(result.current.read.kind).toBe('ready'); });
    load.mockReturnValueOnce(new Promise<Answer>(() => undefined));
    rerender({ shown: record('other'), record: undefined, target: undefined });
    expect(result.current.read).toEqual({ kind: 'loading' });
  });

  it.each([
    [appError('FORBIDDEN', 403), 'denied'],
    [appError('CONFLICT', 409), 'changed'],
    [appError('NOT_FOUND', 404), 'removed'],
    [appError('UNAUTHORIZED', 401), 'sign-in'],
    [appError('UNAVAILABLE', 503), 'failed'],
    [new Error('boom'), 'failed'],
  ])('says why a read failed: %s is %s', async (error, failure) => {
    const load = vi.fn<BackendReader<Answer>>(() => Promise.reject(error));
    const { result } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read).toEqual({ kind: 'failed', failure }); });
  });

  it('keeps the last answer beside a failed read, and reads again on Retry', async () => {
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1', 'a'));
    const { result, rerender } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read.kind).toBe('ready'); });
    load.mockRejectedValueOnce(appError('UNAVAILABLE', 503));
    watching('1:2');
    rerender(bound(record()));
    await waitFor(() => { expect(result.current.read).toEqual({ kind: 'failed', failure: 'failed', value: answer('1:1', 'a') }); });
    load.mockResolvedValueOnce(answer('1:3', 'c'));
    act(() => { result.current.retry(); });
    await waitFor(() => { expect(result.current.read).toEqual({ kind: 'ready', value: answer('1:3', 'c') }); });
    // The answer now covers the fact: nothing more is read.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('asks again when the backend says a change crossed the read, twice at most, and then says it failed', async () => {
    const load = vi.fn<BackendReader<Answer>>(() => Promise.reject(appError('RESET_REQUIRED', 409)));
    const { result } = mount(load, bound(record()));
    await waitFor(() => { expect(result.current.read).toEqual({ kind: 'failed', failure: 'failed' }); });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('is live only while the connection delivers its facts', () => {
    watching('1:1', true);
    const load = vi.fn<BackendReader<Answer>>(async () => answer('1:1'));
    expect(mount(load, bound(record())).result.current.live).toBe(false);
    cleanup();
    watching('1:1', false);
    expect(mount(load, bound(record())).result.current.live).toBe(true);
  });
});
