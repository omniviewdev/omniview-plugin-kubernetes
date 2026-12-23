import * as runtime from '@omniviewdev/runtime/ui/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { openLogs } from './session';

// What the plugin asks the host's log session API for, whatever it reads: one origin, the record the host holds of it, following, with a budget of lines for the whole view, and what the host
// reopens a target with. The runtime is replaced by a recorder: what is under test is the request it is given, and that its answer reaches the host as it is. `openLogStream` throws: the plugin
// reads its logs through the session API only, so a path that reached the stream of the earlier contract would fail here.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    openLogSession: vi.fn(),
    openLogStream: vi.fn(() => {
      throw new Error('the plugin opens no log stream of the earlier contract');
    }),
  };
});

const openLogSession = vi.mocked(runtime.openLogSession);
const openLogStream = vi.mocked(runtime.openLogStream);

const DEPLOYMENT = { metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1' }, spec: { replicas: 2 }, status: { replicas: 2 } };

/** A record of the Deployment as the host holds it: admitted for a connection (`route`), which is the one the session reads through. */
const recordIn = (connection: string) => ({ ...hostRecord(DEPLOYMENT, undefined, 'k8s:apps/deployments'), route: { connection } });

const session = { id: 'session-1' } as unknown as runtime.LogSession;

afterEach(() => {
  vi.clearAllMocks();
});

describe('openLogs: the request', () => {
  it('is the one resource the record holds, read in the connection the record was admitted for: its key, its name, its body and reference as the host holds them, and the route they were admitted under', () => {
    openLogSession.mockReturnValue(session);
    const record = recordIn('kind-a');
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record });
    expect(openLogSession).toHaveBeenCalledTimes(1);
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request?.plugin).toBe('kubernetes');
    expect(request?.connection).toBe('kind-a');
    expect(request?.origins).toEqual([{ resourceKey: 'k8s:apps/deployments', resourceId: 'cart-api', resourceData: runtime.exactBody(record.record), reference: record.record.reference, route: record.route }]);
    expect(request?.origins[0]?.resourceData).toBe(runtime.exactBody(record.record));
    expect(request?.origins[0]?.reference).toBe(record.record.reference);
    expect(request?.origins[0]?.route).toBe(record.route);
  });

  it('reads through the plugin it is installed under, the id the host told the page', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes-qa', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') });
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }));
  });

  it('follows the lines as they are written, with a budget of 1,000 lines for the whole view, and names no selection and no limit: the plugin\'s default sources and its default limit', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') });
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request).toMatchObject({ follow: true, tailBudget: 1000 });
    expect([request?.selection, request?.limit, request?.sinceTime, request?.sinceSeconds, request?.previous]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('chooses nothing the backend decides: no target, no label to group the sources by', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') });
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request).not.toHaveProperty('target');
    expect(request).not.toHaveProperty('params');
    expect(request).not.toHaveProperty('tailLines');
  });
});

describe('openLogs: what the host reopens a target with', () => {
  const since = new Date('2026-12-01T10:00:00.000Z');
  const selection = { rules: [{ defaultsOnly: true }], include: ['checkout/cart-api-1/proxy'], exclude: [] };

  it('is the selection and the limit the session had, Previous, and Since as the time the runtime reads, with no tail', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') }, { selection, limit: 40, since, previous: true });
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request).toMatchObject({ selection, limit: 40, sinceTime: since, previous: true, follow: true, tailBudget: 0 });
    expect(request?.selection).toBe(selection);
    expect(request?.sinceTime).toBe(since);
  });

  it('does not hand the runtime Since under the name the host gives it: the runtime would not read it, and the reader\'s Since would be lost', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') }, { since });
    expect(openLogSession.mock.calls[0]?.[0]).not.toHaveProperty('since');
  });

  it('carries a Previous that is off as off, and opens with the default sources when the host names none', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') }, { previous: false, limit: 20 });
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request?.previous).toBe(false);
    expect(request?.limit).toBe(20);
    expect(request?.selection).toBeUndefined();
  });
});

// A Since reads the whole range: the request carries the time and a tail budget of 0, which is no tail limit. Absent, the runtime would apply its default of 1,000 lines, which cut a range to its last lines. The view's
// buffer bounds what is kept, and its dropped-lines count says what was not.
describe('openLogs: Since and the tail', () => {
  const since = new Date('2026-12-01T10:00:00.000Z');
  const targets = {
    'a Pod': { key: 'k8s:core/pods', name: 'cart-api-1', record: () => ({ ...hostRecord({ metadata: { name: 'cart-api-1', namespace: 'checkout', uid: 'u-2' }, spec: {}, status: {} }, undefined, 'k8s:core/pods'), route: { connection: 'kind-a' } }) },
    'a workload': { key: 'k8s:apps/deployments', name: 'cart-api', record: () => recordIn('kind-a') },
  } as const;

  for (const [label, target] of Object.entries(targets)) {
    const open = (options?: Parameters<typeof openLogs>[1]) => {
      openLogSession.mockReturnValue(session);
      openLogs({ plugin: 'kubernetes', key: target.key, name: target.name, record: target.record() }, options);
      return openLogSession.mock.calls[0]?.[0];
    };

    it(`asks for the range and no tail limit when ${label} is opened with a Since: its time and a tail budget of 0, explicitly`, () => {
      const request = open({ since });
      expect(request?.sinceTime).toBe(since);
      expect(request).toHaveProperty('tailBudget', 0);
    });

    it(`asks for 1,000 lines when ${label} is opened with no Since`, () => {
      expect(open()?.tailBudget).toBe(1000);
      expect(open({ limit: 20, previous: false })?.tailBudget).toBe(1000);
    });

    it(`asks for the range of the previous instance, and no tail limit, when ${label} is opened with a Since and Previous`, () => {
      const request = open({ since, previous: true });
      expect(request).toMatchObject({ sinceTime: since, previous: true, tailBudget: 0 });
    });

    it(`keeps the tail of 1,000 lines for the previous instance of ${label} when there is no Since`, () => {
      expect(open({ previous: true })).toMatchObject({ previous: true, tailBudget: 1000 });
      expect(open({ previous: true })?.sinceTime).toBeUndefined();
    });
  }
});

describe('openLogs: the session', () => {
  it('is the runtime\'s, as it is: nothing stands between the host and the feed', () => {
    openLogSession.mockReturnValue(session);
    expect(openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') })).toBe(session);
  });

  it('makes a new session each time it is asked, and lets a request the runtime refuses reach the host, which opens nothing and says why', () => {
    openLogSession.mockReturnValue(session);
    const open = () => openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') });
    open();
    open();
    expect(openLogSession).toHaveBeenCalledTimes(2);
    openLogSession.mockImplementation(() => {
      throw new TypeError('connection is required');
    });
    expect(open).toThrow('connection is required');
  });

  it('never reaches the stream of the earlier contract', () => {
    openLogSession.mockReturnValue(session);
    openLogs({ plugin: 'kubernetes', key: 'k8s:apps/deployments', name: 'cart-api', record: recordIn('kind-a') }, { previous: true });
    expect(openLogStream).not.toHaveBeenCalled();
  });
});
