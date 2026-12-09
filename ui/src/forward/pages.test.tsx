import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContextV1, PanelHostV1 } from '../contract/v1';
import { KINDS } from '../kinds';
import { hasOverview, useKindDetailPage } from '../kinds/detail/useKindDetailPage';
import * as read from '../kinds/detail/useKindObject';
import { hostRecord } from '../kinds/testing';

import { panelOf } from './forward.testing';

// The Forward port on the pages of the six kinds that have it, as the host draws them: the generic detail page (`useKindDetailPage`) asks each kind's own hook for what it does, and the layout of each kind (`detail.ts`) says where the command is: the
// `forward-port` item of the overflow menu of a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet and a Job, and the primary command of a Service. The two are written apart, by the one id, and this holds them to it: what is under test is the header
// the page gives the host. The read is its own seam (`useKindObject`): here it answers the object the page shows. What the entries and the request are is the hooks' (`./workload.test.ts`, `./service.test.ts`).
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, useConnections: vi.fn() };
});
vi.mock('../kinds/detail/useKindObject', () => ({ useKindObject: vi.fn() }));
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
  { kind: 'Deployment', page: 'deployment', key: 'k8s:apps/deployments', status: { replicas: 2 } },
  { kind: 'StatefulSet', page: 'statefulset', key: 'k8s:apps/statefulsets', status: { replicas: 2 } },
  { kind: 'DaemonSet', page: 'daemonset', key: 'k8s:apps/daemonsets', status: { currentNumberScheduled: 2 } },
  { kind: 'ReplicaSet', page: 'replicaset', key: 'k8s:apps/replicasets', status: { replicas: 2 } },
  { kind: 'Job', page: 'job', key: 'k8s:batch/jobs', status: { active: 1 } },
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
  return renderHook(() => useKindDetailPage(found, context, () => undefined)).result.current.source.view?.commands;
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

  it('is the entry of the port the template declares, in the place the layout has the item, and asks the host for the workload when it is pressed', () => {
    const { forward, panel } = panelOf();
    forward.mockReturnValue(new Promise(() => undefined));
    const menu = mount(kind, page, key, body, panel)?.menu ?? [];
    expect(menu.map((item) => item.id)).toContain('forward-port:0');
    expect(menu.map((item) => item.id)).not.toContain('forward-port');
    expect(menu.find((item) => item.id === 'forward-port:0')).toMatchObject({ label: 'Forward port 8080 (http)', disabled: false });
    act(() => {
      menu.find((item) => item.id === 'forward-port:0')?.onSelect?.();
    });
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'cart-api', resourceKey: key, remotePort: 8080 }));
  });

  it('says why it cannot be pressed, in the item the layout has, on a host that gave the page no ports member: the other items are as they were', () => {
    const menu = mount(kind, page, key, body, { logs: { open: vi.fn() } })?.menu ?? [];
    expect(menu.find((item) => item.id === 'forward-port')).toMatchObject({ label: 'Forward port…', disabled: NO_PORTS });
    expect(menu.filter((item) => item.id !== 'forward-port').every((item) => item.disabled === true)).toBe(true);
  });
});

describe('the Forward port command of a Service\'s page', () => {
  const service = (ports: readonly object[]) => ({ spec: { type: 'ClusterIP', selector: { app: 'cart-api' }, ports } });

  it('is the header\'s primary command, and asks the host for the Service when it is pressed: the commands that have an action no longer say the label of those that have none', () => {
    const { forward, panel } = panelOf();
    forward.mockReturnValue(new Promise(() => undefined));
    const commands = mount('Service', 'service', 'k8s:/services', service([{ name: 'http', port: 80, targetPort: 8080 }]), panel);
    expect(commands?.primary).toMatchObject({ id: 'forward-port', label: 'Forward port…' });
    expect(commands?.primary?.disabledReason).toBeUndefined();
    expect(commands?.primary).not.toHaveProperty('menu');
    expect(commands?.menu?.every((item) => item.disabled === true)).toBe(true);
    act(() => {
      commands?.primary?.onSelect();
    });
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'cart-api', resourceKey: 'k8s:/services', remotePort: 80 }));
  });

  it('is a menu button of the ports for a Service of several', () => {
    const commands = mount('Service', 'service', 'k8s:/services', service([{ name: 'http', port: 80 }, { name: 'https', port: 443 }]), panelOf().panel);
    expect(commands?.primary?.menu?.map((item) => item.kind === 'action' && item.label)).toEqual(['Forward port 80 (http)', 'Forward port 443 (https)']);
  });

  it('says why it cannot be pressed on a host that gave the page no ports member, as its reason', () => {
    const commands = mount('Service', 'service', 'k8s:/services', service([{ name: 'http', port: 80 }]), { logs: { open: vi.fn() } });
    expect(commands?.primary).toMatchObject({ id: 'forward-port', disabledReason: NO_PORTS });
  });
});
