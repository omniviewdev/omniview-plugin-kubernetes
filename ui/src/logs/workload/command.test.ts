import * as runtime from '@omniviewdev/runtime/ui/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LogSessionV1, PanelHostV1, RouteV1 } from '../../contract/v1';
import type { KindActionsInput } from '../../kinds/definition';
import { deploymentDefinition } from '../../kinds/deployments/definition';
import { jobDefinition } from '../../kinds/jobs/definition';
import { hostRecord } from '../../kinds/testing';
import { NO_PANEL } from '../command';

import { workloadLogs, workloadLogsCommand, type WorkloadLogsInputs } from './command';

// The Logs command of a workload's header, which a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet and a Job share: what pressing it does, and why it cannot be pressed. It asks the host, through the panel
// handle the host gave the page (`ctx.panel`), to open a session in ITS Logs tool for this workload's target (`./target.ts`). The press is the shared command's (`../command.ts`); what is the workload's is when it
// has no logs: no pods, which its status says by the counts of its kind (`podCounts`), and no current record of it to open the session from. The runtime is replaced by a recorder, for the one test that opens the session.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, openLogSession: vi.fn() };
});

const openLogSession = vi.mocked(runtime.openLogSession);

const DEPLOYMENT = { metadata: { name: 'cart-api', namespace: 'checkout' }, spec: { replicas: 2 }, status: { replicas: 2, readyReplicas: 2 } };
const PAGE: RouteV1 = { page: 'deployment', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } };

/** A record of the workload as the host holds it: admitted for a connection. */
const recordOf = (object: unknown) => ({ ...hostRecord(object, undefined, 'k8s:apps/deployments'), route: { connection: 'kind-a' } });

function handle(answer: LogSessionV1 | undefined = { id: 'session-1', close: vi.fn() }) {
  const open = vi.fn<PanelHostV1['logs']['open']>(() => answer);
  const panel: PanelHostV1 = { logs: { open } };
  return { panel, open };
}

function inputs(over: Partial<WorkloadLogsInputs> = {}): WorkloadLogsInputs {
  return { plugin: 'kubernetes', panel: handle().panel, kind: deploymentDefinition, record: recordOf(DEPLOYMENT), podCounts: ['replicas'], namespace: 'checkout', name: 'cart-api', scope: 'kind-a', route: PAGE, ...over };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('workloadLogsCommand: pressed', () => {
  it('opens a session in the Logs tool through the panel handle, for the workload, and has no reason not to', () => {
    const { panel, open } = handle();
    const record = recordOf(DEPLOYMENT);
    const command = workloadLogsCommand(inputs({ panel, record }));
    expect(command.disabledReason).toBeUndefined();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'deployment/kind-a/checkout/cart-api',
        title: 'cart-api',
        scope: 'kind-a',
        resource: {
          label: 'Deployment cart-api',
          kind: 'Deployment',
          icon: 'rocket',
          addressKey: record.addressKey,
          type: { provider: 'kubernetes', type: 'k8s:apps/deployments' },
          route: { page: 'deployment', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } },
        },
        open: expect.any(Function),
      }),
    );
  });

  it('asks again each time it is pressed, with the same id: the host knows the workload from the id, and the same workload is the same target', () => {
    const { panel, open } = handle();
    const command = workloadLogsCommand(inputs({ panel }));
    command.onSelect();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]?.[0].id).toBe(open.mock.calls[1]?.[0].id);
  });

  it('says the kind it is the logs of in the target: a Job is not a Deployment', () => {
    const { panel, open } = handle();
    workloadLogsCommand(inputs({ panel, kind: jobDefinition, route: { ...PAGE, page: 'job' }, podCounts: ['active', 'succeeded', 'failed'], record: recordOf({ ...DEPLOYMENT, status: { succeeded: 1 } }) })).onSelect();
    expect(open.mock.calls[0]?.[0]).toMatchObject({ id: 'job/kind-a/checkout/cart-api', resource: { label: 'Job cart-api', kind: 'Job' } });
  });
});

describe('workloadLogsCommand: the reasons it cannot be pressed', () => {
  it('says that this host cannot show logs when it gave the page no panel handle, and opens nothing', () => {
    const command = workloadLogsCommand(inputs({ panel: undefined }));
    expect(command.disabledReason).toBe(NO_PANEL);
    expect(() => {
      command.onSelect();
    }).not.toThrow();
  });

  it('gives the host\'s reason first when both hold: a host that cannot show logs cannot show them when the workload has pods either', () => {
    expect(workloadLogsCommand(inputs({ panel: undefined, record: recordOf({ ...DEPLOYMENT, status: {} }) })).disabledReason).toBe(NO_PANEL);
  });

  it.each([
    ['a status that counts no pod (the API leaves a count that is zero out)', { ...DEPLOYMENT, spec: { replicas: 0 }, status: { observedGeneration: 3 } }],
    ['a status that counts zero', { ...DEPLOYMENT, spec: { replicas: 0 }, status: { replicas: 0 } }],
    ['no status at all', { metadata: DEPLOYMENT.metadata, spec: { replicas: 2 } }],
  ])('says the Deployment has no pods for %s, and never asks the host for a session that can only be empty', (_, object) => {
    const { panel, open } = handle();
    const command = workloadLogsCommand(inputs({ panel, record: recordOf(object) }));
    expect(command.disabledReason).toBe('This Deployment has no pods, so it has no logs to read.');
    command.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('says the kind it is: a Job that never started has no pods', () => {
    const command = workloadLogsCommand(inputs({ kind: jobDefinition, podCounts: ['active', 'succeeded', 'failed'], record: recordOf({ metadata: DEPLOYMENT.metadata, spec: { suspend: true }, status: {} }) }));
    expect(command.disabledReason).toBe('This Job has no pods, so it has no logs to read.');
  });

  it('says it needs the current workload when it has none to open the session from: the page is reading it again, or has lost it', () => {
    const { panel, open } = handle();
    const command = workloadLogsCommand(inputs({ panel, record: undefined }));
    expect(command.disabledReason).toBe('Logs need the current Deployment in this connection.');
    command.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('gives the host\'s reason before the need of a current workload', () => {
    expect(workloadLogsCommand(inputs({ panel: undefined, record: undefined })).disabledReason).toBe(NO_PANEL);
  });
});

describe('workloadLogsCommand: when the workload has pods', () => {
  it.each([
    ['the count of the first name', ['replicas'], { replicas: 1 }],
    ['the count of a later name, the first being zero or left out', ['active', 'succeeded', 'failed'], { active: 0, failed: 2 }],
    ['a count that is not the first of its kind', ['currentNumberScheduled', 'numberMisscheduled'], { numberMisscheduled: 1 }],
  ])('has logs to open for %s', (_, podCounts, status) => {
    const { panel, open } = handle();
    const command = workloadLogsCommand(inputs({ panel, podCounts, record: recordOf({ ...DEPLOYMENT, status }) }));
    expect(command.disabledReason).toBeUndefined();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('counts only the names its kind gives: the counts of another kind say nothing of its pods', () => {
    const command = workloadLogsCommand(inputs({ podCounts: ['active'], record: recordOf({ ...DEPLOYMENT, status: { replicas: 3 } }) }));
    expect(command.disabledReason).toBe('This Deployment has no pods, so it has no logs to read.');
  });

  it('does not take a count that is not a number for pods: a status of an unknown shape says none', () => {
    const command = workloadLogsCommand(inputs({ record: recordOf({ ...DEPLOYMENT, status: { replicas: '3' } }) }));
    expect(command.disabledReason).toBe('This Deployment has no pods, so it has no logs to read.');
  });
});

describe('workloadLogs: what the page of a kind asks for', () => {
  const input = (over: Partial<KindActionsInput> = {}): KindActionsInput => ({
    page: 'deployment',
    name: 'cart-api',
    panel: handle().panel,
    record: recordOf(DEPLOYMENT),
    plugin: 'kubernetes',
    route: PAGE,
    namespace: 'checkout',
    scope: 'kind-a',
    ...over,
  });

  it('is the one command that does something, Logs, from what the page tells its kind\'s hook, and nothing else: no dialog, no operation', () => {
    const { panel, open } = handle();
    const page = workloadLogs(deploymentDefinition, ['replicas'], input({ panel }));
    expect(Object.keys(page.actions)).toEqual(['logs']);
    expect(page.dialog).toBeUndefined();
    expect(page.operation).toBeUndefined();
    expect(page.actions.logs?.disabledReason).toBeUndefined();
    page.actions.logs?.onSelect();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'deployment/kind-a/checkout/cart-api', title: 'cart-api', scope: 'kind-a' }));
  });

  it('opens the session of the workload the page shows, through the plugin the page is installed under and in the connection of its record', () => {
    const { panel, open } = handle();
    workloadLogs(deploymentDefinition, ['replicas'], input({ panel, plugin: 'kubernetes-qa' })).actions.logs?.onSelect();
    open.mock.calls[0]?.[0].open();
    expect(openLogSession).toHaveBeenCalledTimes(1);
    expect(openLogSession).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa', connection: 'kind-a', origins: [expect.objectContaining({ resourceKey: 'k8s:apps/deployments', resourceId: 'cart-api' })] }));
  });

  it('says why it cannot, from the same rules: no current record of the workload, and no pods', () => {
    expect(workloadLogs(deploymentDefinition, ['replicas'], input({ record: undefined })).actions.logs?.disabledReason).toBe('Logs need the current Deployment in this connection.');
    expect(workloadLogs(deploymentDefinition, ['replicas'], input({ record: recordOf({ ...DEPLOYMENT, status: {} }) })).actions.logs?.disabledReason).toBe('This Deployment has no pods, so it has no logs to read.');
    expect(workloadLogs(deploymentDefinition, ['replicas'], input({ panel: undefined })).actions.logs?.disabledReason).toBe(NO_PANEL);
  });
});
