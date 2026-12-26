import type { ContextV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKLOADS } from '../../kinds';
import { hasOverview, useKindDetailPage } from '../../kinds/detail/useKindDetailPage';
import * as read from '../../kinds/detail/useKindObject';
import { hostRecord } from '../../kinds/testing';

// A workload with Pods offers Logs through the host panel. A CronJob has no Pods of its own and offers no Logs control.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { useFakeBinding } = await import('../../history/fakeBinding');
  return {
    ...actual,
    useBinding: useFakeBinding,
    useConnections: vi.fn(),
    openLogSession: vi.fn(),
    openLogStream: vi.fn(() => {
      throw new Error('the plugin opens no log stream of the earlier contract');
    }),
  };
});
vi.mock('../../kinds/detail/useKindObject', () => ({ useKindObject: vi.fn() }));
// The page of a workload lists its Pods: they are still being read here.
vi.mock('../../kinds/detail/useWorkloadObjects', () => ({ useWorkloadObjects: () => ({ phase: 'reading', pods: [], sets: [] }) }));
vi.mock('../../extensions/capabilities', () => ({ useCapabilities: vi.fn(), useRowCapabilities: vi.fn() }));

const connections = vi.mocked(runtime.useConnections);
const openLogSession = vi.mocked(runtime.openLogSession);
const openLogStream = vi.mocked(runtime.openLogStream);
const useKindObject = vi.mocked(read.useKindObject);

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const idOf = (name: string) => `${name}-54c660ecd1`;
const META = { name: 'cart-api', namespace: 'checkout', uid: 'u-1', creationTimestamp: '2026-11-20T10:00:00Z' };

/** The pages of the workloads that have an overview, by Kind: what the plugin's registry holds, and what the generic page draws. */
const KINDS = Object.fromEntries(WORKLOADS.filter(hasOverview).map((kind) => [kind.kind, kind]));

type Case = {
  readonly kind: string;
  /** The id of the page of one object of the kind, and the plugin's key for its resource. */
  readonly page: string;
  readonly key: string;
  readonly icon: string;
  readonly logsSlot: 'primary' | 'secondary';
  /** What the workload's status says when it has pods, and when it has none, as the API words it. */
  readonly pods: ReadonlyArray<readonly [string, object]>;
  readonly none: ReadonlyArray<readonly [string, object]>;
};

const CASES: readonly Case[] = [
  {
    kind: 'Deployment',
    page: 'deployment',
    key: 'k8s:apps/deployments',
    icon: 'rocket',
    logsSlot: 'secondary',
    pods: [['three replicas', { spec: { replicas: 3 }, status: { replicas: 3, readyReplicas: 3 } }]],
    none: [
      ['scaled to zero (the status leaves a count that is zero out)', { spec: { replicas: 0 }, status: { observedGeneration: 4 } }],
      ['a status that is empty', { spec: { replicas: 1 }, status: {} }],
    ],
  },
  {
    kind: 'StatefulSet',
    page: 'statefulset',
    key: 'k8s:apps/statefulsets',
    icon: 'list-ordered',
    logsSlot: 'secondary',
    pods: [['two replicas', { spec: { replicas: 2 }, status: { replicas: 2, readyReplicas: 1 } }]],
    none: [['scaled to zero', { spec: { replicas: 0 }, status: { replicas: 0 } }]],
  },
  {
    kind: 'DaemonSet',
    page: 'daemonset',
    key: 'k8s:apps/daemonsets',
    icon: 'server-cog',
    logsSlot: 'secondary',
    pods: [
      ['pods on three nodes', { status: { desiredNumberScheduled: 3, currentNumberScheduled: 3, numberReady: 3 } }],
      ['a pod on a node it is not supposed to run on', { status: { desiredNumberScheduled: 0, currentNumberScheduled: 0, numberMisscheduled: 1 } }],
    ],
    none: [['no pod placed on any node yet', { status: { desiredNumberScheduled: 3, currentNumberScheduled: 0, numberMisscheduled: 0, numberReady: 0 } }]],
  },
  {
    kind: 'ReplicaSet',
    page: 'replicaset',
    key: 'k8s:apps/replicasets',
    icon: 'copy',
    logsSlot: 'primary',
    pods: [['two replicas', { spec: { replicas: 2 }, status: { replicas: 2, readyReplicas: 2 } }]],
    none: [['an old ReplicaSet of a Deployment, scaled to zero', { spec: { replicas: 0 }, status: { replicas: 0 } }]],
  },
  {
    kind: 'Job',
    page: 'job',
    key: 'k8s:batch/jobs',
    icon: 'clipboard-check',
    logsSlot: 'primary',
    pods: [
      ['a pod that runs', { spec: { completions: 1 }, status: { active: 1, startTime: '2026-12-01T11:00:00Z' } }],
      ['a pod that finished', { spec: { completions: 1 }, status: { succeeded: 1, startTime: '2026-12-01T11:00:00Z', completionTime: '2026-12-01T11:05:00Z' } }],
      ['a pod that failed', { spec: { completions: 1 }, status: { failed: 1, startTime: '2026-12-01T11:00:00Z' } }],
    ],
    none: [['a Job that never started (it is suspended)', { spec: { completions: 1, suspend: true }, status: {} }]],
  },
];

const know = (...names: readonly string[]) => {
  const data = names.map((name) => ({ id: idOf(name), name, labels: { 'kubeconfig.path': '~/.kube/config' }, data: { context: name } }));
  connections.mockReturnValue({ connections: { data, isPending: false } } as never);
};

const connect = vi.fn(async () => undefined);
const retry = vi.fn(async () => undefined);
const refresh = vi.fn(async () => undefined);

/** What the page's read answers for the workload: loaded and current, unless a test says otherwise. */
function view(record: read.KindObjectView['record'], over: Partial<read.KindObjectView> = {}): read.KindObjectView {
  return { state: { kind: 'loaded' }, failure: undefined, record, currentRecord: record, deleted: false, unfollowed: false, live: true, refreshing: false, connect, retry, refresh, ...over };
}

/** The page of the workload as the host mounts it: the panel handle records what it is asked, and the header's Logs command is the one of its commands that has the id `logs`. */
function mount(kind: Pick<Case, 'kind' | 'page' | 'key'>, body: object, { panel = true, over = {}, plugin = 'kubernetes' }: { readonly panel?: boolean; readonly over?: Partial<read.KindObjectView>; readonly plugin?: string } = {}) {
  const record = { ...hostRecord({ metadata: META, ...body }, undefined, kind.key), route: { connection: idOf('kind-a') } };
  useKindObject.mockReturnValue(view(record, over));
  const open = vi.fn<PanelHostV1['logs']['open']>(() => ({ id: 'session-1', close: vi.fn() }));
  const context: ContextV1 = {
    plugin,
    route: { page: kind.page, connection: idOf('kind-a'), params: { namespace: 'checkout', name: 'cart-api' } },
    ...(panel ? { panel: { logs: { open } } } : {}),
  };
  const found = KINDS[kind.kind];
  if (found === undefined) {
    throw new Error(`the registry has no page of one ${kind.kind}`);
  }

  const { source } = renderHook(() => useKindDetailPage(found, context, () => undefined)).result.current;
  const commands = source.view?.commands;
  const labelled = [commands?.primary, ...(commands?.secondary ?? []), commands?.danger];
  return { record, open, commands, logs: labelled.find((command) => command?.id === 'logs'), labelled };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  know('kind-a');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe.each(CASES)('the Logs command of a $kind\'s page', (kind) => {
  it.each(kind.pods)('opens a session in the Logs tool for the workload when it has pods: %s', (_, body) => {
    const { logs, open } = mount(kind, body);
    expect(logs).toMatchObject({ id: 'logs', label: 'Logs' });
    expect(logs?.disabledReason).toBeUndefined();
    logs?.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `${kind.page}/${idOf('kind-a')}/checkout/cart-api`,
        title: 'cart-api',
        scope: 'kind-a',
        resource: {
          label: `${kind.kind} cart-api`,
          kind: kind.kind,
          icon: kind.icon,
          addressKey: expect.any(String),
          type: { provider: 'kubernetes', type: kind.key },
          route: { page: kind.page, connection: idOf('kind-a'), params: { namespace: 'checkout', name: 'cart-api' } },
        },
      }),
    );
  });

  it('reads the workload itself when the host asks for the session: its record as the page holds it, through the plugin the page is installed under, as its own resource', () => {
    const { logs, open, record } = mount(kind, kind.pods[0]?.[1] ?? {}, { plugin: 'kubernetes-qa' });
    logs?.onSelect();
    open.mock.calls[0]?.[0].open();
    expect(openLogSession).toHaveBeenCalledTimes(1);
    expect(openLogSession).toHaveBeenCalledWith({
      plugin: 'kubernetes-qa',
      connection: idOf('kind-a'),
      origins: [{ resourceKey: kind.key, resourceId: 'cart-api', resourceData: runtime.exactBody(record.record), reference: record.record.reference, route: record.route }],
      follow: true,
      tailBudget: 1000,
    });
    expect(openLogStream).not.toHaveBeenCalled();
  });

  it.each(kind.none)('says the workload has no pods for %s, and asks the host for nothing', (_, body) => {
    const { logs, open } = mount(kind, body);
    expect(logs?.disabledReason).toBe(`This ${kind.kind} has no pods, so it has no logs to read.`);
    logs?.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('says that this host cannot show logs when the host gave the page no panel handle', () => {
    const { logs } = mount(kind, kind.pods[0]?.[1] ?? {}, { panel: false });
    expect(logs?.disabledReason).toBe('This version of Omniview cannot show logs here.');
  });

  it('needs the current workload: it is disabled with its reason while the page reads the workload again, and enabled when the read is done', () => {
    const body = kind.pods[0]?.[1] ?? {};
    const again = mount(kind, body, { over: { refreshing: true } });
    expect(again.logs?.disabledReason).toBe(`Logs need the current ${kind.kind} in this connection.`);
    again.logs?.onSelect();
    expect(again.open).not.toHaveBeenCalled();
    cleanup();
    expect(mount(kind, body).logs?.disabledReason).toBeUndefined();
  });

  it('places Logs without masking the catalog primary or adding placeholder buttons', () => {
    const { labelled, commands } = mount(kind, kind.pods[0]?.[1] ?? {});
    expect(labelled.flatMap((command) => command === undefined ? [] : [command.id])).toEqual(['logs']);
    expect(commands?.primary?.id).toBe(kind.logsSlot === 'primary' ? 'logs' : undefined);
  });
});

it.each([false, true])('offers Logs beside the catalog actions of a CronJob that has run, suspended or not (%s)', (suspend) => {
  const cronjob = { kind: 'CronJob', page: 'cronjob', key: 'k8s:batch/cronjobs' };
  const body = { spec: { schedule: '*/5 * * * *', suspend }, status: { lastScheduleTime: '2026-12-01T00:00:00Z' } };
  const { commands, logs } = mount(cronjob, body);
  expect(commands?.primary).toBeUndefined();
  expect(logs?.disabledReason).toBeUndefined();
});
