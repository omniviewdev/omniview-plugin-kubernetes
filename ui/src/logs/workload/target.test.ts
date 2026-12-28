import type { RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { daemonSetDefinition } from '../../kinds/daemonsets/definition';
import { deploymentDefinition } from '../../kinds/deployments/definition';
import { jobDefinition } from '../../kinds/jobs/definition';
import { replicaSetDefinition } from '../../kinds/replicasets/definition';
import { statefulSetDefinition } from '../../kinds/statefulsets/definition';
import { hostRecord } from '../../kinds/testing';

import { workloadLogTarget, workloadLogTargetId, type WorkloadLogTargetInputs } from './target';

// What the plugin hands the host to open the logs of a workload (the panel handle's `LogTargetV1`, owner decision A20): plain data and one function, the same for a Deployment, a StatefulSet, a DaemonSet, a
// ReplicaSet and a Job. The id names what is read and is the same each time the same thing is read, the title is what the tab says, and `open` is the one place a session is made: `openLogSession` of the
// runtime's curated entry, on the workload as its own resource (the backend finds its pods), with the options the host reopens it with. The runtime is replaced by a recorder: what is under test is the request it
// is given and that its answer reaches the host as it is. `openLogStream` throws: a workload's logs are read through the session API only.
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

/** Each kind of workload: its definition, the id of its page (which is the first part of its target's id), the glyph of its tile and the plugin's key for the resource a session is opened on. */
const KINDS = [
  { definition: deploymentDefinition, kind: 'Deployment', page: 'deployment', key: 'k8s:apps/deployments', icon: 'rocket' },
  { definition: statefulSetDefinition, kind: 'StatefulSet', page: 'statefulset', key: 'k8s:apps/statefulsets', icon: 'list-ordered' },
  { definition: daemonSetDefinition, kind: 'DaemonSet', page: 'daemonset', key: 'k8s:apps/daemonsets', icon: 'server-cog' },
  { definition: replicaSetDefinition, kind: 'ReplicaSet', page: 'replicaset', key: 'k8s:apps/replicasets', icon: 'copy' },
  { definition: jobDefinition, kind: 'Job', page: 'job', key: 'k8s:batch/jobs', icon: 'clipboard-check' },
] as const;

const OBJECT = { metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1' }, spec: { replicas: 2, selector: { matchLabels: { app: 'cart-api' } } }, status: { replicas: 2 } };
const pageOf = (page: string): RouteV1 => ({ page, connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } });

/** A record of the workload as the host holds it: admitted for a connection (`route`), which is the one the session reads through. */
const recordIn = (connection: string, object: unknown = OBJECT) => ({ ...hostRecord(object), route: { connection } });

function inputs(kind: (typeof KINDS)[number], over: Partial<WorkloadLogTargetInputs> = {}): WorkloadLogTargetInputs {
  return { plugin: 'kubernetes', kind: kind.definition, record: recordIn('kind-a'), namespace: 'checkout', name: 'cart-api', scope: 'kind-a', route: pageOf(kind.page), ...over };
}

const [DEPLOYMENT, STATEFULSET] = KINDS;

afterEach(() => {
  vi.clearAllMocks();
});

describe('workloadLogTargetId: names what is read, the same each time', () => {
  it('is the kind, the connection, the namespace and the workload, so a registry can list the workload and one workload can be told from another', () => {
    expect(workloadLogTargetId('deployment', 'kind-a', 'checkout', 'cart-api')).toBe('deployment/kind-a/checkout/cart-api');
    expect(workloadLogTargetId('statefulset', 'kind-a', 'checkout', 'cart-db')).toBe('statefulset/kind-a/checkout/cart-db');
  });

  it('is the id of its page for every kind the plugin reads', () => {
    expect(KINDS.map((kind) => workloadLogTarget(inputs(kind)).id)).toEqual([
      'deployment/kind-a/checkout/cart-api',
      'statefulset/kind-a/checkout/cart-api',
      'daemonset/kind-a/checkout/cart-api',
      'replicaset/kind-a/checkout/cart-api',
      'job/kind-a/checkout/cart-api',
    ]);
  });

  it('is the same for the same workload whatever the record it was read from, and differs for another kind, connection, namespace or name: a Deployment and a StatefulSet of one name are two targets', () => {
    const first = workloadLogTarget(inputs(DEPLOYMENT));
    const later = workloadLogTarget(inputs(DEPLOYMENT, { record: recordIn('kind-a', { ...OBJECT, status: { replicas: 5 } }) }));
    expect(later.id).toBe(first.id);
    const ids = new Set([
      first.id,
      workloadLogTarget(inputs(STATEFULSET)).id,
      workloadLogTarget(inputs(DEPLOYMENT, { record: recordIn('kind-b') })).id,
      workloadLogTarget(inputs(DEPLOYMENT, { namespace: 'monitoring' })).id,
      workloadLogTarget(inputs(DEPLOYMENT, { name: 'payment-gateway' })).id,
    ]);
    expect(ids.size).toBe(5);
  });

  it('keeps two different workloads apart even when a connection holds the characters the id is cut at', () => {
    expect(workloadLogTargetId('deployment', 'arn:aws:eks:eu-west-1:1:cluster/prod', 'a', 'b')).not.toBe(workloadLogTargetId('deployment', 'arn:aws:eks:eu-west-1:1:cluster', 'prod/a', 'b'));
    expect(workloadLogTargetId('job', 'a/b', 'c', 'd')).not.toBe(workloadLogTargetId('job', 'a', 'b/c', 'd'));
    expect(workloadLogTargetId('job', 'a/b', 'c', 'd')).toBe('job/a%2Fb/c/d');
  });
});

describe.each(KINDS)('workloadLogTarget of a $kind: what the tab and the card say', (kind) => {
  const record = recordIn('kind-a');
  const target = workloadLogTarget(inputs(kind, { record }));

  it('has the workload\'s name as the tab\'s title, the connection as its scope, and the id of what is read', () => {
    expect(target.title).toBe('cart-api');
    expect(target.scope).toBe('kind-a');
    expect(target.id).toBe(`${kind.page}/kind-a/checkout/cart-api`);
  });

  it('has the workload as the resource: its whole display text, its kind, the glyph of the kind, the page of this workload as the link, and the host\'s key for it and the type it is of, which the tab and the card draw it by', () => {
    expect(target.resource).toEqual({
      label: `${kind.kind} cart-api`,
      kind: kind.kind,
      icon: kind.icon,
      addressKey: record.addressKey,
      type: { provider: 'kubernetes', type: kind.key },
      route: { page: kind.page, connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } },
    });
  });

  it('links to the page as the page was opened: a page opened with no connection in its route is linked without one, so the link finds the tab that is open', () => {
    const none = workloadLogTarget(inputs(kind, { route: { ...pageOf(kind.page), connection: undefined } }));
    expect(none.resource?.route).toEqual({ page: kind.page, connection: undefined, params: { namespace: 'checkout', name: 'cart-api' } });
  });

  it('names the workload by the identity the page was asked for, not by every parameter the route happens to carry', () => {
    const extra = workloadLogTarget(inputs(kind, { route: { ...pageOf(kind.page), params: { namespace: 'checkout', name: 'cart-api', tab: 'overview' } } }));
    expect(extra.resource?.route?.params).toEqual({ namespace: 'checkout', name: 'cart-api' });
  });

  it('opens no session until the host asks for it', () => {
    workloadLogTarget(inputs(kind));
    expect(openLogSession).not.toHaveBeenCalled();
  });
});

describe.each(KINDS)('workloadLogTarget of a $kind: the session it opens', (kind) => {
  const session = { id: 'session-1' } as unknown as runtime.LogSession;

  it('is the workload read as its own resource, through the runtime\'s session API, from its record as the host holds it, following, with a budget of 1,000 lines, and with the default selection of its pods', () => {
    openLogSession.mockReturnValue(session);
    const record = recordIn('kind-a');
    workloadLogTarget(inputs(kind, { record })).open();
    expect(openLogSession).toHaveBeenCalledTimes(1);
    expect(openLogSession).toHaveBeenCalledWith({
      plugin: 'kubernetes',
      connection: 'kind-a',
      origins: [{ resourceKey: kind.key, resourceId: 'cart-api', resourceData: runtime.exactBody(record.record), reference: record.record.reference, route: record.route }],
      follow: true,
      tailBudget: 1000,
    });
    const request = openLogSession.mock.calls[0]?.[0];
    expect(request?.origins[0]?.resourceData).toBe(runtime.exactBody(record.record));
    expect(request?.origins[0]?.reference).toBe(record.record.reference);
    expect(request?.origins[0]?.route).toBe(record.route);
    expect(request?.selection).toBeUndefined();
    expect(request).not.toHaveProperty('target');
    expect(request).not.toHaveProperty('params');
  });

  it('opens again with the options the host reopens it with: the reader\'s Since and Previous, and the selection and limit the session had', () => {
    openLogSession.mockReturnValue(session);
    const since = new Date('2026-12-01T10:00:00.000Z');
    const selection = { rules: [{ defaultsOnly: true }], include: ['checkout/cart-api-1/app'], exclude: [] };
    workloadLogTarget(inputs(kind)).open({ selection, limit: 40, since, previous: true });
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ selection, limit: 40, sinceTime: since, previous: true }));
    expect(openLogSession.mock.calls[0]?.[0]).not.toHaveProperty('since');
  });

  it('hands the host the session as it is, and never reaches the stream of the earlier contract', () => {
    openLogSession.mockReturnValue(session);
    expect(workloadLogTarget(inputs(kind)).open()).toBe(session);
    expect(openLogStream).not.toHaveBeenCalled();
  });
});

describe('workloadLogTarget: the session it opens, for the plugin it is installed under', () => {
  it('reads through the id the host told the page, and lets a failure to make a session reach the host, which refuses the session and says why', () => {
    const session = { id: 'session-1' } as unknown as runtime.LogSession;
    openLogSession.mockReturnValue(session);
    const target = workloadLogTarget(inputs(DEPLOYMENT, { plugin: 'kubernetes-qa' }));
    target.open();
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }));
    openLogSession.mockImplementation(() => {
      throw new TypeError('connection is required');
    });
    expect(() => target.open()).toThrow('connection is required');
  });
});
