import type { RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../../kinds/testing';
import type { ContainerKind } from '../../podspec/containers';
import { podPageDefinition } from '../index';

import { podLogTarget, podLogTargetId, podSourceVisual, type PodLogTargetInputs } from './target';

// What the plugin hands the host to open the logs of a Pod (the panel handle's `LogTargetV1`, owner decision A20): plain data and one function. The id names what is read and is the same each time
// the same thing is read, the title is what the tab says, and `open` is the one place a session is made: `openLogSession` of the runtime's curated entry, for the Pod, following, with the options the host
// reopens it with. The runtime is replaced by a recorder: what is under test is the request it is given and that its answer reaches the host as it is. `openLogStream` throws: the Pod's logs are read through the
// session API only.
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

const POD = { metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1' }, spec: { nodeName: 'node-1', containers: [{ name: 'app' }, { name: 'proxy' }] }, status: { phase: 'Running' } };
const PAGE: RouteV1 = { page: 'pod', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } };

/** A record of the Pod as the host holds it: admitted for a connection (`route`), which is the one the session reads through. */
const recordIn = (connection: string, object: unknown = POD) => ({ ...hostRecord(object), route: { connection } });

function inputs(over: Partial<PodLogTargetInputs> = {}): PodLogTargetInputs {
  return { plugin: 'kubernetes', record: recordIn('kind-a'), namespace: 'checkout', name: 'cart-api', scope: 'kind-a', route: PAGE, ...over };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('podLogTargetId: names what is read, the same each time', () => {
  it('is the connection, the namespace and the Pod, so a registry can list the Pod and one Pod can be told from another', () => {
    expect(podLogTargetId('kind-a', 'checkout', 'cart-api')).toBe('pod/kind-a/checkout/cart-api');
  });

  it('is the same for the same Pod whatever the record it was read from, and differs for another connection, namespace or Pod', () => {
    const first = podLogTarget(inputs());
    const later = podLogTarget(inputs({ record: recordIn('kind-a', { ...POD, status: { phase: 'Succeeded' } }) }));
    expect(later.id).toBe(first.id);
    const ids = new Set([
      first.id,
      podLogTarget(inputs({ record: recordIn('kind-b') })).id,
      podLogTarget(inputs({ namespace: 'monitoring' })).id,
      podLogTarget(inputs({ name: 'payment-gateway' })).id,
    ]);
    expect(ids.size).toBe(4);
  });

  it('keeps two different Pods apart even when a connection holds the characters the id is cut at', () => {
    expect(podLogTargetId('arn:aws:eks:eu-west-1:1:cluster/prod', 'a', 'b')).not.toBe(podLogTargetId('arn:aws:eks:eu-west-1:1:cluster', 'prod/a', 'b'));
    expect(podLogTargetId('a/b', 'c', 'd')).not.toBe(podLogTargetId('a', 'b/c', 'd'));
  });

  it('has one more part for one container, encoded as the others are, and the id of every container of the Pod is today\'s', () => {
    expect(podLogTargetId('kind-a', 'checkout', 'cart-api', undefined)).toBe('pod/kind-a/checkout/cart-api');
    expect(podLogTargetId('kind-a', 'checkout', 'cart-api', 'app')).toBe('pod/kind-a/checkout/cart-api/app');
    expect(podLogTargetId('kind-a', 'checkout', 'cart-api', 'a/b c')).toBe('pod/kind-a/checkout/cart-api/a%2Fb%20c');
  });

  it('tells each container, and all of them, apart; a container name cannot move the cut between the parts', () => {
    const ids = new Set([
      podLogTargetId('kind-a', 'checkout', 'cart-api'),
      podLogTargetId('kind-a', 'checkout', 'cart-api', 'app'),
      podLogTargetId('kind-a', 'checkout', 'cart-api', 'proxy'),
      podLogTargetId('kind-a', 'checkout', 'cart-api/app'),
    ]);
    expect(ids.size).toBe(4);
  });
});

describe('podLogTarget: what the tab and the card say', () => {
  const target = podLogTarget(inputs());

  it('has the Pod\'s name as the tab\'s title, the connection as its scope, and the id of what is read', () => {
    expect(target.title).toBe('cart-api');
    expect(target.scope).toBe('kind-a');
    expect(target.id).toBe('pod/kind-a/checkout/cart-api');
  });

  it('has the Pod as the resource: its whole display text, its kind, the Pod\'s glyph, the page of this Pod as the link, and the host\'s key for the Pod and the type it is of, which the tab and the card draw it by', () => {
    const record = recordIn('kind-a');
    expect(podLogTarget(inputs({ record })).resource).toEqual({
      label: 'Pod cart-api',
      kind: 'Pod',
      icon: podPageDefinition.tile.icon,
      addressKey: record.addressKey,
      type: { provider: 'kubernetes', type: 'k8s:/pods' },
      route: { page: 'pod', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } },
    });
  });

  it('links to the page as the page was opened: a page opened with no connection in its route is linked without one, so the link finds the tab that is open', () => {
    const none = podLogTarget(inputs({ route: { page: 'pod', connection: undefined, params: { namespace: 'checkout', name: 'cart-api' } } }));
    expect(none.resource?.route).toEqual({ page: 'pod', connection: undefined, params: { namespace: 'checkout', name: 'cart-api' } });
  });

  it('names the Pod by the identity the page was asked for, not by every parameter the route happens to carry', () => {
    const extra = podLogTarget(inputs({ route: { ...PAGE, params: { namespace: 'checkout', name: 'cart-api', tab: 'overview' } } }));
    expect(extra.resource?.route?.params).toEqual({ namespace: 'checkout', name: 'cart-api' });
  });

  it('opens no session until the host asks for it', () => {
    podLogTarget(inputs());
    expect(openLogSession).not.toHaveBeenCalled();
  });
});

describe('podLogTarget: one container of the Pod', () => {
  const target = podLogTarget(inputs({ container: 'proxy' }));

  it('has an id of its own, and a title that tells its session from the Pod\'s and from the other containers\': what tells sessions apart goes last', () => {
    expect(target.id).toBe('pod/kind-a/checkout/cart-api/proxy');
    expect(target.title).toBe('cart-api/proxy');
    expect(podLogTarget(inputs()).id).toBe('pod/kind-a/checkout/cart-api');
    expect(podLogTarget(inputs()).title).toBe('cart-api');
  });

  it('is still the Pod the lines belong to, in the same connection: the card\'s resource and scope do not change', () => {
    expect(target.scope).toBe('kind-a');
    const record = recordIn('kind-a');
    expect(podLogTarget(inputs({ record, container: 'proxy' })).resource).toEqual(podLogTarget(inputs({ record })).resource);
  });

  it('opens the Pod\'s session with a selection that pins that container: a rule on the `container` dimension, and no source id of its own', () => {
    openLogSession.mockReturnValue({ id: 'session-1' } as unknown as runtime.LogSession);
    const record = recordIn('kind-a');
    podLogTarget(inputs({ record, container: 'proxy' })).open();
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({
      origins: [{ resourceKey: 'k8s:/pods', resourceId: 'cart-api', resourceData: runtime.exactBody(record.record), reference: record.record.reference, route: record.route }],
      selection: { rules: [{ where: [{ key: 'container', values: ['proxy'] }] }], include: [], exclude: [] },
    }));
  });

  it('is reopened with the selection the host kept, which is the reader\'s now and not the pin of the first opening', () => {
    openLogSession.mockReturnValue({ id: 'session-1' } as unknown as runtime.LogSession);
    const selection = { rules: [{ defaultsOnly: true }], include: [], exclude: [] };
    podLogTarget(inputs({ container: 'proxy' })).open({ selection });
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ selection }));
  });
});

describe('podLogTarget: the session it opens', () => {
  const session = { id: 'session-1' } as unknown as runtime.LogSession;

  it('is the Pod read through the runtime\'s session API, from its record as the host holds it, following, with a budget of 1,000 lines, and with no choice of containers: the default selection of a Pod is every one of them', () => {
    openLogSession.mockReturnValue(session);
    const record = recordIn('kind-a');
    podLogTarget(inputs({ record })).open();
    expect(openLogSession).toHaveBeenCalledTimes(1);
    expect(openLogSession).toHaveBeenCalledWith({
      plugin: 'kubernetes',
      connection: 'kind-a',
      origins: [{ resourceKey: 'k8s:/pods', resourceId: 'cart-api', resourceData: runtime.exactBody(record.record), reference: record.record.reference, route: record.route }],
      follow: true,
      tailBudget: 1000,
      sourceVisual: expect.any(Function),
    });
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request?.origins[0]?.resourceData).toBe(runtime.exactBody(record.record));
    expect(request?.origins[0]?.reference).toBe(record.record.reference);
    expect(request?.origins[0]?.route).toBe(record.route);
    expect(request?.selection).toBeUndefined();
    expect(request).not.toHaveProperty('target');
    expect(request).not.toHaveProperty('params');
  });

  it('reads through the plugin it is installed under, the id the host told the page', () => {
    openLogSession.mockReturnValue(session);
    podLogTarget(inputs({ plugin: 'kubernetes-qa' })).open();
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }));
  });

  it('opens again with the options the host reopens it with: the reader\'s Since and Previous, and the selection and limit the session had', () => {
    openLogSession.mockReturnValue(session);
    const since = new Date('2026-12-01T10:00:00.000Z');
    const selection = { rules: [], include: ['checkout/cart-api/proxy'], exclude: [] };
    podLogTarget(inputs()).open({ selection, limit: 5, since, previous: true });
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ selection, limit: 5, sinceTime: since, previous: true }));
  });

  it('hands the host the session as it is: the feed is the runtime\'s, with nothing in between', () => {
    openLogSession.mockReturnValue(session);
    expect(podLogTarget(inputs()).open()).toBe(session);
  });

  it('makes a new session each time it is asked, and lets a failure to make one reach the host, which refuses the session and says why', () => {
    openLogSession.mockReturnValue(session);
    const target = podLogTarget(inputs());
    target.open();
    target.open();
    expect(openLogSession).toHaveBeenCalledTimes(2);
    openLogSession.mockImplementation(() => {
      throw new TypeError('connection is required');
    });
    expect(() => target.open()).toThrow('connection is required');
  });

  it('never reaches the stream of the earlier contract', () => {
    openLogSession.mockReturnValue(session);
    podLogTarget(inputs()).open();
    expect(openLogStream).not.toHaveBeenCalled();
  });
});

describe('podSourceVisual: what a source of the Pod\'s session is drawn as in the strip and the picker of the sources', () => {
  const ADDRESS = 'address:row:7';
  const source = (labels: Record<string, string>) => ({ id: 's', label: 's', labels });

  it('is the part of the Pod its container is: the Pod\'s key with the category of the container\'s kind, by what the Pod\'s spec says of it', () => {
    const kinds = new Map<string, ContainerKind>([['app', 'regular'], ['setup', 'init'], ['debug', 'ephemeral']]);
    const visual = podSourceVisual(ADDRESS, kinds);
    expect(visual(source({ container: 'app' }))).toEqual({ visual: runtime.resourceVisualKey(ADDRESS, ['container', 'app']) });
    expect(visual(source({ container: 'setup' }))).toEqual({ visual: runtime.resourceVisualKey(ADDRESS, ['initContainer', 'setup']) });
    expect(visual(source({ container: 'debug' }))).toEqual({ visual: runtime.resourceVisualKey(ADDRESS, ['ephemeralContainer', 'debug']) });
  });

  it('is a regular container for one the Pod\'s spec does not know, and none for a source that is no container of the Pod', () => {
    const visual = podSourceVisual(ADDRESS, undefined);
    expect(visual(source({ container: 'late' }))).toEqual({ visual: runtime.resourceVisualKey(ADDRESS, ['container', 'late']) });
    expect(visual(source({}))).toBeUndefined();
    expect(visual(source({ container: '' }))).toBeUndefined();
  });

  it('is what the session is opened with, keyed by the Pod\'s own address and the kinds the page read from its spec', () => {
    openLogSession.mockReturnValue({ id: 'session-1' } as unknown as runtime.LogSession);
    const record = recordIn('kind-a');
    podLogTarget(inputs({ record, kinds: new Map<string, ContainerKind>([['setup', 'init']]) })).open();
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request?.sourceVisual?.(source({ container: 'setup' }))).toEqual({ visual: runtime.resourceVisualKey(record.addressKey, ['initContainer', 'setup']) });
  });
});
