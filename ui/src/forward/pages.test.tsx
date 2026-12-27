import type { ContextV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KINDS } from '../kinds';
import { hasOverview, useKindDetailPage } from '../kinds/detail/useKindDetailPage';
import * as read from '../kinds/detail/useKindObject';
import { hostRecord } from '../kinds/testing';

import { panelOf, startForward } from './forward.testing';

// Workload pages place port choices in overflow. A Service uses one primary button. These tests exercise the header of each owning page.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  // The page's graph binding (the Pods a Service selects) is the host's: here it holds nothing.
  return { ...actual, useConnections: vi.fn(), useBinding: vi.fn(() => ({ data: undefined, state: { phase: 'idle', freshness: 'stale', coverage: 'unknown', source: { owner: 'graph', key: 'k' } }, refresh: async () => undefined })) };
});
vi.mock('../kinds/detail/useKindObject', () => ({ useKindObject: vi.fn() }));
// The page of a workload lists its Pods: they are still being read here.
vi.mock('../kinds/detail/useWorkloadObjects', () => ({ useWorkloadObjects: () => ({ phase: 'reading', pods: [], sets: [] }) }));
vi.mock('../extensions/capabilities', () => ({ useCapabilities: vi.fn(), useRowCapabilities: vi.fn() }));

const connections = vi.mocked(runtime.useConnections);
const useKindObject = vi.mocked(read.useKindObject);

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const CONNECTION = 'kind-a-54c660ecd1';
const PAGES = Object.fromEntries(KINDS.filter(hasOverview).map((kind) => [kind.kind, kind]));

const NO_PORTS = 'This version of Omniview cannot forward ports here.';

const TEMPLATE = { template: { spec: { containers: [{ name: 'app', ports: [{ name: 'http', containerPort: 8080 }] }] } } };

/** What each kind's page is called, its plugin key and what its object says: a selector that finds Pods, a template with a port, and the status of a workload that has pods. */
const WORKLOADS = [
  { kind: 'Deployment', page: 'deployment', key: 'k8s:apps/deployments', status: { replicas: 2, readyReplicas: 2 } },
  { kind: 'StatefulSet', page: 'statefulset', key: 'k8s:apps/statefulsets', status: { replicas: 2, readyReplicas: 2 } },
  { kind: 'DaemonSet', page: 'daemonset', key: 'k8s:apps/daemonsets', status: { currentNumberScheduled: 2 } },
  { kind: 'ReplicaSet', page: 'replicaset', key: 'k8s:apps/replicasets', status: { replicas: 2, readyReplicas: 2 } },
  { kind: 'Job', page: 'job', key: 'k8s:batch/jobs', status: { active: 1, ready: 1 } },
] as const;

/** The page of one object of a kind as the host mounts it, on a panel handle that forwards (or the one given), and the commands of its header. */
function mount(kind: string, page: string, key: string, body: object, panel?: PanelHostV1) {
  const record = { ...hostRecord({ metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1', creationTimestamp: '2026-11-20T10:00:00Z' }, ...body }, undefined, key), route: { connection: CONNECTION } };
  useKindObject.mockReturnValue({
    state: { kind: 'loaded' },
    failure: undefined,
    record,
    currentRecord: record,
    deleted: false,
    live: true,
    refreshing: false,
    connect: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  });
  const found = PAGES[kind];
  if (found === undefined) {
    throw new Error(`the registry has no page of one ${kind}`);
  }

  const context: ContextV1 = { plugin: 'kubernetes', route: { page, connection: CONNECTION, params: { namespace: 'checkout', name: 'cart-api' } }, panel };
  const hook = renderHook(() => useKindDetailPage(found, context, () => undefined));
  // A press of an entry, then what the person does in the dialog the page's layer holds.
  const forward = (select: (() => void) | undefined) => {
    act(() => {
      select?.();
    });
    startForward(hook.result.current.source.view?.layer);
  };
  return { ...hook.result.current.source.view?.commands, forward };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  connections.mockReturnValue({ connections: { data: [{ id: CONNECTION, name: 'kind-a', labels: { 'kubeconfig.path': '~/.kube/config' }, data: { context: 'kind-a' } }], isPending: false } } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe.each(WORKLOADS)('the Forward port item of a $kind\'s page', ({ kind, page, key, status }) => {
  const body = { spec: { selector: { matchLabels: { app: 'cart-api' } }, ...TEMPLATE }, status };

  it('offers the template port in overflow and opens it for the exact workload', () => {
    const { forward, panel } = panelOf();
    forward.mockReturnValue(new Promise(() => undefined));
    const { menu = [], forward: press } = mount(kind, page, key, body, panel);
    expect(menu).toMatchObject([{ id: 'forward-port:0', label: 'Forward port 8080 (http)…', disabled: false }]);
    press(menu[0]?.onSelect);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'cart-api', resourceKey: key, remotePort: 8080 }));
  });

  it('explains why forwarding is unavailable when the host has no port forwarder', () => {
    const { menu } = mount(kind, page, key, body, { logs: { open: vi.fn() } });
    expect(menu).toMatchObject([{ id: 'forward-port', label: 'Forward port…', disabled: NO_PORTS }]);
  });
});

describe('the Forward port command of a Service\'s page', () => {
  const service = (ports: readonly object[]) => ({ spec: { type: 'ClusterIP', selector: { app: 'cart-api' }, ports } });

  it('opens the Service port from its primary button without adding overflow entries', () => {
    const { forward, panel } = panelOf();
    forward.mockReturnValue(new Promise(() => undefined));
    const commands = mount('Service', 'service', 'k8s:/services', service([{ name: 'http', port: 80, targetPort: 8080 }]), panel);
    expect(commands.primary).toMatchObject({ id: 'forward-port', label: 'Forward port…' });
    expect(commands.primary?.disabledReason).toBeUndefined();
    expect(commands.primary).not.toHaveProperty('menu');
    expect(commands.menu).toBeUndefined();
    commands.forward(commands.primary?.onSelect);
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'cart-api', resourceKey: 'k8s:/services', remotePort: 80 }));
  });

  it('is a menu button of the ports for a Service of several', () => {
    const commands = mount('Service', 'service', 'k8s:/services', service([{ name: 'http', port: 80 }, { name: 'https', port: 443 }]), panelOf().panel);
    expect(commands.primary?.menu?.map((item) => item.kind === 'action' && item.label)).toEqual(['Forward port 80 (http)…', 'Forward port 443 (https)…']);
  });

  it('says why it cannot be pressed on a host that gave the page no ports member, as its reason', () => {
    const commands = mount('Service', 'service', 'k8s:/services', service([{ name: 'http', port: 80 }]), { logs: { open: vi.fn() } });
    expect(commands.primary).toMatchObject({ id: 'forward-port', disabledReason: NO_PORTS });
  });
});
