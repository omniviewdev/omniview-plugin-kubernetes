import * as runtime from '@omniviewdev/runtime/ui/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { openLogs } from './session';

// What the plugin asks the host for, whatever it reads: the logs signal of the one resource that the record names, following, with a tail for the whole view, and what the host reopens a target with. The runtime is
// replaced by a recorder: what is under test is the request it is given, and that its answer reaches the host as it is.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), openSignalLogs: vi.fn() }));

const openSignalLogs = vi.mocked(runtime.openSignalLogs);

const DEPLOYMENT = { metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1' }, spec: { replicas: 2 }, status: { replicas: 2 } };

/** A record of the Deployment as the host holds it: admitted for a connection (`route`), which is the one the session reads through. */
const held = hostRecord(DEPLOYMENT, undefined, 'k8s:apps/deployments');
const record = { ...held, route: { connection: 'kind-a' }, record: { ...held.record, reference: { ...held.record.reference, incarnation: 'u-1' } } };

const session = { id: 'session-1' } as unknown as runtime.LogSession;

/** The request that the runtime is given. */
function asked(options?: Parameters<typeof openLogs>[1], more: Partial<Parameters<typeof openLogs>[0]> = {}) {
  openSignalLogs.mockReturnValue(session);
  openLogs({ plugin: 'kubernetes', record, ...more }, options);
  return openSignalLogs.mock.calls.at(-1)?.[0];
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('openLogs: the request', () => {
  it('is the logs signal of the resource the record holds, by its address, read in the connection the record was admitted for, following, with a tail of 1,000 lines and the sources and the limit of the backend', () => {
    expect(asked()).toEqual({ plugin: 'kubernetes', connection: 'kind-a', subject: { reference: { address: record.record.reference.address } }, signal: 'logs', follow: true, tail: 1000 });
  });

  it('names no incarnation, so that a resource made again under its name goes on in the log that is open', () => {
    expect(asked()?.subject?.reference).not.toHaveProperty('incarnation');
  });

  it('reads through the plugin it is installed under, the id the host told the page', () => {
    expect(asked(undefined, { plugin: 'kubernetes-qa' })?.plugin).toBe('kubernetes-qa');
  });
});

describe('openLogs: what the host reopens a target with', () => {
  const since = new Date('2026-12-01T10:00:00.000Z');
  const selection = { rules: [{ defaultsOnly: true }], include: ['checkout/cart-api-1/proxy'], exclude: [] };

  it('is the selection and the limit the session had, Previous, and Since, whose whole range is read: with no tail, which would cut it to its last lines', () => {
    expect(asked({ selection, limit: 40, since, previous: true })).toMatchObject({ selection, limit: 40, since, previous: true, follow: true, tail: 0 });
  });

  it('keeps the tail when there is no Since, also of the previous instance', () => {
    expect(asked({ previous: true })).toMatchObject({ previous: true, tail: 1000 });
    expect(asked({ previous: false, limit: 20 })).toMatchObject({ previous: false, limit: 20, tail: 1000 });
  });

  it('takes the place of the selection that the target was made with', () => {
    const pinned = { rules: [], include: ['checkout/cart-api-1/app'], exclude: [] };
    expect(asked(undefined, { selection: pinned })?.selection).toBe(pinned);
    expect(asked({ selection }, { selection: pinned })?.selection).toBe(selection);
  });
});

describe('openLogs: the session', () => {
  it('is the runtime\'s, as it is, and a new one each time', () => {
    openSignalLogs.mockReturnValue(session);
    expect(openLogs({ plugin: 'kubernetes', record })).toBe(session);
    openLogs({ plugin: 'kubernetes', record });
    expect(openSignalLogs).toHaveBeenCalledTimes(2);
  });

  it('lets a request the runtime refuses reach the host, which opens nothing and says why', () => {
    openSignalLogs.mockImplementation(() => {
      throw new TypeError('connection is required');
    });
    expect(() => openLogs({ plugin: 'kubernetes', record })).toThrow('connection is required');
  });
});
