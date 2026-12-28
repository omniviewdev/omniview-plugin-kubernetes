import { jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PageGraph } from '../history/pageGraph';
import { createPageGraph } from '../history/testing';
import { hostRecord } from '../kinds/testing';

import { decodeServiceEndpoints, SERVICE_ENDPOINTS_ACTION } from './read';
import { useNetworkRead } from './useNetworkRead';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => {
  const { useFakeBinding } = await import('../history/fakeBinding');
  return { ...(await original<typeof runtime>()), callAction: vi.fn(), useBinding: useFakeBinding };
});

// When the page asks the backend what a Service's selector finds, and what it makes of what comes back. The backend is the test's: it answers when the test says. What is under test is how many asks there are (one for the Service, one for each change of it and of
// the history, none for time), that what is drawn stays drawn while the next answer is on its way and when it fails, that an answer that says what the last said is the last, and that an ask that was overtaken or ended delivers nothing.

const calls = vi.mocked(runtime.callAction);
const SERVICE = (selector: string, version = '1') => hostRecord({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop', uid: 'u1', resourceVersion: version }, spec: { selector: { app: selector } } }, 'row:web', 'k8s:/services');
const identified = (record: HostRecord): HostRecord => ({ ...record, record: { ...record.record, reference: { ...record.record.reference, incarnation: 'u1' } } });
const ENDPOINTS = { state: 'ok', total: 2, ready: 2, notReady: 0, terminating: 0, slices: 1, truncated: false };
const answerOf = (ready: number) => jsonToValue({ endpoints: { ...ENDPOINTS, ready, notReady: 2 - ready } });

type Pending = { readonly request: Parameters<typeof runtime.callAction>[0]; readonly answer: (ready: number) => Promise<void>; readonly fail: (error?: unknown) => Promise<void> };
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
      answer: async (ready) => {
        resolve(answerOf(ready));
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

function mount(record: HostRecord | undefined, history: PageGraph | undefined, enabled = true) {
  return renderHook((input: { record: HostRecord | undefined }) => useNetworkRead({ pluginID: 'kubernetes', record: input.record, action: SERVICE_ENDPOINTS_ACTION, decode: decodeServiceEndpoints, enabled, graph: history }), { initialProps: { record } });
}

const readyCount = (value: ReturnType<typeof mount>['result']['current']['read']) => (value.kind === 'ready' && value.value.endpoints.state === 'ok' ? value.value.endpoints.ready : undefined);

describe('what the page asks', () => {
  it('asks nothing before it holds the object, or for an object that has nothing to ask', () => {
    mount(undefined, undefined);
    mount(identified(SERVICE('web')), undefined, false);
    expect(calls).not.toHaveBeenCalled();
  });

  it('asks the action of the object with no input: the selector is the cluster\'s, never the page\'s', async () => {
    const record = identified(SERVICE('web'));
    const { result } = mount(record, undefined);
    expect(result.current.read.kind).toBe('loading');
    expect(calls).toHaveBeenCalledTimes(1);
    expect(pending[0]?.request).toMatchObject({ pluginID: 'kubernetes', request: { route: record.route, reference: record.record.reference, action: SERVICE_ENDPOINTS_ACTION, input: jsonToValue({}) } });
    await pending[0]?.answer(2);
    expect(readyCount(result.current.read)).toBe(2);
  });

  it('asks again for the object when the record changes, and keeps what is drawn while it asks', async () => {
    const { result, rerender } = mount(identified(SERVICE('web')), undefined);
    await pending[0]?.answer(2);

    rerender({ record: identified(SERVICE('other', '2')) });

    expect(calls).toHaveBeenCalledTimes(2);
    expect(readyCount(result.current.read)).toBe(2);
    await pending[1]?.answer(1);
    expect(readyCount(result.current.read)).toBe(1);
  });

  it('asks once for each change the host tells of the history, one at a time, and for nothing else', async () => {
    const history = createPageGraph();
    const { result } = mount(identified(SERVICE('web')), history.page);
    await pending[0]?.answer(2);
    expect(calls).toHaveBeenCalledTimes(1);

    await act(async () => {
      history.change({ data: true });
      history.change({ data: true });
    });
    expect(calls).toHaveBeenCalledTimes(2);

    // Changes that come while an ask is out are one more.
    await act(async () => {
      history.change({ data: true });
      history.change({ data: true });
    });
    expect(calls).toHaveBeenCalledTimes(2);
    await pending[1]?.answer(1);
    expect(calls).toHaveBeenCalledTimes(3);
    await pending[2]?.answer(2);
    expect(readyCount(result.current.read)).toBe(2);
  });

  it('keeps the answer it has when the next says what the last said: the value is the same one', async () => {
    const history = createPageGraph();
    const { result } = mount(identified(SERVICE('web')), history.page);
    await pending[0]?.answer(2);
    const held = result.current.read;

    await act(async () => {
      history.change({ data: true });
    });
    await pending[1]?.answer(2);

    expect(result.current.read).toBe(held);
  });

  it('keeps what is drawn when a later ask fails, and says failed for one that has nothing drawn; Retry asks again', async () => {
    const history = createPageGraph();
    const { result } = mount(identified(SERVICE('web')), history.page);
    await pending[0]?.fail();
    expect(result.current.read.kind).toBe('failed');

    await act(async () => {
      result.current.retry();
    });
    expect(result.current.read.kind).toBe('loading');
    await pending[1]?.answer(2);
    expect(readyCount(result.current.read)).toBe(2);

    await act(async () => {
      history.change({ data: true });
    });
    await pending[2]?.fail();
    expect(readyCount(result.current.read)).toBe(2);
  });

  it('says failed for an answer the page cannot read', async () => {
    const { result } = mount(identified(SERVICE('web')), undefined);
    // An answer with no endpoints is not an answer the backend gives.
    calls.mockResolvedValueOnce(jsonToValue({ pods: {} }));
    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    expect(result.current.read.kind).toBe('failed');
  });

  it('delivers nothing for an ask that was overtaken, and asks nothing once the page has gone', async () => {
    const history = createPageGraph();
    const { result, rerender, unmount } = mount(identified(SERVICE('web')), history.page);
    rerender({ record: identified(SERVICE('other', '2')) });
    expect(pending[0]?.request.signal?.aborted).toBe(true);
    // The overtaken ask answers late: what it says is not drawn.
    await pending[0]?.answer(0);
    expect(result.current.read.kind).toBe('loading');
    await pending[1]?.answer(1);
    expect(readyCount(result.current.read)).toBe(1);

    await act(async () => {
      history.change({ data: true });
    });
    expect(calls).toHaveBeenCalledTimes(3);
    unmount();
    expect(pending[2]?.request.signal?.aborted).toBe(true);
    await act(async () => {
      history.change({ data: true });
    });
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it('is loading for another object than the one it read, never the first one\'s answer', async () => {
    const { result, rerender } = mount(identified(SERVICE('web')), undefined);
    await pending[0]?.answer(2);
    const other = hostRecord({ metadata: { name: 'api', namespace: 'shop' }, spec: {} }, 'row:api', 'k8s:/services');
    rerender({ record: { ...other, record: { ...other.record, reference: { ...other.record.reference, incarnation: 'u2' } } } });
    expect(result.current.read.kind).toBe('loading');
  });
});
