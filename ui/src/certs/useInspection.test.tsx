import { jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { INSPECT_ACTION } from './model';
import { wireOf } from './testing';
import { useInspection, type InspectionRead } from './useInspection';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), callAction: vi.fn() }));

// When the page asks the backend what the keys of a Secret hold, and what it makes of what comes back. The backend is the test's: it answers when the test says. What is under test is how many asks there are (one for the object, one for each
// change of it, none for time and none for an object the page cannot name), that what is drawn stays drawn while the next answer is on its way and when it fails, and that an answer for another object is never drawn for this one.

const calls = vi.mocked(runtime.callAction);

/** The Secret the page holds, in a revision of the cluster's and as one incarnation (`null`: the host named none). */
const SECRET = (version = '1', uid: string | null = 'u1'): HostRecord => {
  const record = hostRecord({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'web-tls', namespace: 'shop', resourceVersion: version } }, 'row:web-tls', 'k8s:/secrets');
  return { ...record, record: { ...record.record, sourceRevision: version, reference: { ...record.record.reference, ...(uid === null ? {} : { incarnation: uid }) } } };
};

/** An error as the host hands it to a page. */
const refusal = (code: string, status: number): Error => Object.assign(new Error('The host said something.'), { type: 'omniview:resource/error', code, status, title: 'Title', detail: 'The host said something.' });

type Pending = {
  readonly request: Parameters<typeof runtime.callAction>[0];
  readonly answer: (golden?: string) => Promise<void>;
  /** An answer that is not a golden: whatever the backend might say. */
  readonly say: (value: unknown) => Promise<void>;
  readonly fail: (error?: unknown) => Promise<void>;
};
let pending: Pending[] = [];

beforeEach(() => {
  pending = [];
  calls.mockReset();
  calls.mockImplementation(async (request) => {
    const { promise, resolve, reject } = Promise.withResolvers<runtime.Value>();
    request.signal?.addEventListener('abort', () => {
      reject(request.signal?.reason);
    });
    pending.push({
      request,
      answer: async (golden = 'tls-pair') => {
        resolve(jsonToValue(wireOf(golden)));
        await act(async () => Promise.resolve());
      },
      say: async (value) => {
        resolve(jsonToValue(value));
        await act(async () => Promise.resolve());
      },
      fail: async (error = new Error('refused')) => {
        reject(error);
        await act(async () => Promise.resolve());
      },
    });
    return promise;
  });
});

afterEach(cleanup);

function mount(record: HostRecord | undefined, enabled = true) {
  return renderHook((input: { record: HostRecord | undefined }) => useInspection({ pluginID: 'kubernetes', record: input.record, enabled }), { initialProps: { record } });
}

const typeOf = (read: InspectionRead) => (read.kind === 'ready' ? read.value.type : read.kind);

describe('what the page asks', () => {
  it('asks nothing before it holds the record, for an object that has nothing to ask, or for one that names no incarnation', () => {
    expect(mount(undefined).result.current.read.kind).toBe('idle');
    expect(mount(SECRET(), false).result.current.read.kind).toBe('idle');
    expect(mount(SECRET('1', null)).result.current.read.kind).toBe('idle');
    expect(calls).not.toHaveBeenCalled();
  });

  it('asks the action of the object with no input, naming its incarnation: what it reads is the cluster\'s, never the page\'s', async () => {
    const record = SECRET();
    const { result } = mount(record);
    expect(result.current.read.kind).toBe('loading');
    expect(calls).toHaveBeenCalledTimes(1);
    expect(pending[0]?.request).toMatchObject({ pluginID: 'kubernetes', request: { route: record.route, reference: { ...record.record.reference, incarnation: 'u1' }, action: INSPECT_ACTION, input: jsonToValue({}) } });
    await pending[0]?.answer();
    expect(typeOf(result.current.read)).toBe('kubernetes.io/tls');
  });

  it('asks again when the cluster\'s version of the object changes, and keeps what is drawn while it asks', async () => {
    const { result, rerender } = mount(SECRET('1'));
    await pending[0]?.answer('tls-pair');

    rerender({ record: SECRET('2') });

    expect(calls).toHaveBeenCalledTimes(2);
    expect(typeOf(result.current.read)).toBe('kubernetes.io/tls');
    await pending[1]?.answer('tls-expired');
    const { read } = result.current;
    expect(read.kind === 'ready' && read.value.sources[0]?.bundle.blocks[0]?.kind === 'certificate' && read.value.sources[0].bundle.blocks[0].certificate.notAfter).toBe(Date.UTC(2016, 0, 1));
  });

  it('asks once for a record that is rendered again and is the same one', async () => {
    const record = SECRET();
    const { rerender } = mount(record);
    rerender({ record });
    rerender({ record });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('does not draw what was read of one incarnation for another: an object made again under its name is another object', async () => {
    const { result, rerender } = mount(SECRET('1', 'u1'));
    await pending[0]?.answer();

    rerender({ record: SECRET('1', 'u2') });

    expect(calls).toHaveBeenCalledTimes(2);
    expect(result.current.read.kind).toBe('loading');
    expect(pending[0]?.request.signal?.aborted).toBe(true);
  });

  it('delivers nothing of an ask that was overtaken: the older answer never replaces the newer', async () => {
    const { result, rerender } = mount(SECRET('1'));
    rerender({ record: SECRET('2') });

    await pending[1]?.answer('tls-expired');
    await pending[0]?.answer('tls-pair').catch(() => undefined);

    const { read } = result.current;
    expect(read.kind === 'ready' && read.value.sources[0]?.bundle.blocks[0]?.kind === 'certificate' && read.value.sources[0].bundle.blocks[0].certificate.notAfter).toBe(Date.UTC(2016, 0, 1));
  });

  it('keeps the object that is drawn when the next ask fails, and says nothing of a failure it did not have', async () => {
    const { result, rerender } = mount(SECRET('1'));
    await pending[0]?.answer();

    rerender({ record: SECRET('2') });
    await pending[1]?.fail();

    expect(typeOf(result.current.read)).toBe('kubernetes.io/tls');
  });
});

describe('when the answer does not come', () => {
  it.each([
    ['FORBIDDEN', 403],
    ['UNAUTHORIZED', 401],
  ])('says that the cluster refused when the answer is %s', async (code, status) => {
    const { result } = mount(SECRET());
    await pending[0]?.fail(refusal(code, status));
    expect(result.current.read).toEqual({ kind: 'failed', why: 'refused' });
  });

  it('says that the object changed when it is not the one that was shown', async () => {
    const { result } = mount(SECRET());
    await pending[0]?.fail(refusal('CONFLICT', 409));
    expect(result.current.read).toEqual({ kind: 'failed', why: 'changed' });
  });

  it('says that the read failed for anything else, and for an answer the page cannot read', async () => {
    const first = mount(SECRET());
    await pending[0]?.fail(refusal('UNAVAILABLE', 503));
    expect(first.result.current.read).toEqual({ kind: 'failed', why: 'failed' });

    const second = mount(SECRET('3'));
    await pending[1]?.say({ resourceVersion: '41', sources: 'none' });
    expect(second.result.current.read).toEqual({ kind: 'failed', why: 'failed' });
  });

  it('asks again for the read that failed, and for no other, when told to', async () => {
    const { result } = mount(SECRET());
    await pending[0]?.fail(refusal('UNAVAILABLE', 503));
    expect(result.current.read.kind).toBe('failed');

    act(() => { result.current.retry(); });
    expect(result.current.read.kind).toBe('loading');
    expect(calls).toHaveBeenCalledTimes(2);
    await pending[1]?.answer();
    expect(typeOf(result.current.read)).toBe('kubernetes.io/tls');
  });

  it('ends the ask when the page goes: nothing is delivered to it', async () => {
    const { unmount } = mount(SECRET());
    unmount();
    expect(pending[0]?.request.signal?.aborted).toBe(true);
  });
});
