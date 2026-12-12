import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PortForwardSessionV1 } from '../contract/v1';
import { daemonSetDefinition } from '../kinds/daemonsets/definition';
import type { KindActionsInput, KindDefinition, KindRow } from '../kinds/definition';
import { deploymentDefinition } from '../kinds/deployments/definition';
import { jobDefinition } from '../kinds/jobs/definition';
import { replicaSetDefinition } from '../kinds/replicasets/definition';
import { statefulSetDefinition } from '../kinds/statefulsets/definition';
import { hostRecord } from '../kinds/testing';

import { actionsOf, panelOf, refusal } from './forward.testing';

// The Forward port of the page of a workload that makes Pods, for the five kinds that share it: a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet and a Job. Each kind's own definition wires the hook (`detail.useActions`), so what is under test
// is what the page of each gives the header: the entries of the overflow menu's `forward-port` item, which the layout of each kind has. What pressing one asks of the host (the workload's own key, and the part of its record the host's workload
// forwarder reads: the selector that finds the Pods, which the reference does not carry), and why an item that cannot be pressed says it cannot. The entries and the operation are `useForward`'s (`./useForward.test.ts`).

afterEach(cleanup);

type Case = {
  readonly definition: Pick<KindDefinition<KindRow>, 'type' | 'kind' | 'detail'>;
  /** The plugin's key for the kind, as the host's workload forwarder is registered under it: the request names the workload by it. */
  readonly key: string;
  /** What the status says when the workload has pods that run and are ready, as the API words it, and when its pods are not ready yet. */
  readonly ready: object;
  readonly unready: object;
  /** What the status says when it has no pod a forward can reach, as the API words it: the counts it leaves out are zero. */
  readonly idle: object;
};

const CASES: readonly Case[] = [
  { definition: deploymentDefinition, key: 'k8s:apps/deployments', ready: { replicas: 3, readyReplicas: 3 }, unready: { replicas: 3 }, idle: { observedGeneration: 4 } },
  { definition: statefulSetDefinition, key: 'k8s:apps/statefulsets', ready: { replicas: 2, readyReplicas: 2 }, unready: { replicas: 2 }, idle: { replicas: 0 } },
  {
    definition: daemonSetDefinition,
    key: 'k8s:apps/daemonsets',
    ready: { desiredNumberScheduled: 3, currentNumberScheduled: 3, numberReady: 3 },
    unready: { desiredNumberScheduled: 3, currentNumberScheduled: 3, numberReady: 0 },
    idle: { desiredNumberScheduled: 3, currentNumberScheduled: 0, numberMisscheduled: 0, numberReady: 0 },
  },
  { definition: replicaSetDefinition, key: 'k8s:apps/replicasets', ready: { replicas: 2, readyReplicas: 2 }, unready: { replicas: 2 }, idle: { replicas: 0 } },
  { definition: jobDefinition, key: 'k8s:batch/jobs', ready: { active: 1, ready: 1 }, unready: { active: 1 }, idle: { succeeded: 1, completionTime: '2026-12-01T11:05:00Z' } },
];

const APP = { name: 'app', image: 'cart:1', ports: [{ name: 'http', containerPort: 8080 }] };

/** A workload as the cluster serves it: a selector that finds its Pods by labels, a Pod template with one container that declares one port, and the status given. `spec` replaces members of the spec. */
const workload = (status: object, spec: Record<string, unknown> = {}) => ({
  metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1' },
  spec: { selector: { matchLabels: { app: 'cart-api' } }, template: { metadata: { labels: { app: 'cart-api' } }, spec: { containers: [APP] } }, ...spec },
  status,
});

/** A Pod template of the containers given. */
const template = (...containers: readonly object[]) => ({ template: { spec: { containers } } });

const NO_PORTS = 'This version of Omniview cannot forward ports here.';

/** The hook of the kind's page on a record of the kind and on a panel handle whose `forward` is the recorder; `press` presses the action at an index of the item's entries in a user action of its own, as the kit's menu does. */
function mount({ definition }: Case, object: unknown, over: Partial<KindActionsInput> = {}) {
  const useActions = definition.detail?.useActions;
  if (useActions === undefined) {
    throw new Error(`the ${definition.kind} has no commands that do something`);
  }

  const { forward, panel } = panelOf();
  const record = hostRecord(object, undefined, definition.type);
  const page = definition.detail?.page ?? '';
  const base: KindActionsInput = {
    page,
    name: 'cart-api',
    panel,
    settings: undefined,
    connection: 'kind-a',
    record,
    plugin: 'kubernetes',
    route: { page, connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } },
    namespace: 'checkout',
    scope: 'kind-a',
  };
  const hook = renderHook((props: KindActionsInput) => useActions(props), { initialProps: { ...base, ...over } });
  const entries = () => hook.result.current.menu?.['forward-port'] ?? [];
  const press = (index: number) => {
    act(() => {
      actionsOf(entries())[index]?.onSelect();
    });
  };
  return { forward, record, hook, entries, press };
}

describe.each(CASES)('the Forward port of a $definition.kind\'s page', (kase) => {
  const { definition, key, ready, unready, idle } = kase;
  const { kind } = definition;

  it('is the entries of the item the layout has for it, in no other member of the page\'s commands: Logs is the one action, and it is as it was', () => {
    const { hook } = mount(kase, workload(ready));
    expect(Object.keys(hook.result.current.menu ?? {})).toEqual(['forward-port']);
    expect(Object.keys(hook.result.current.actions)).toEqual(['logs']);
    expect(hook.result.current.actions.logs?.disabledReason).toBeUndefined();
    expect(hook.result.current.dialog).toBeUndefined();
    expect(hook.result.current.operation).toBeUndefined();
  });

  it('offers the one TCP port the Pod template declares as one flat entry, and pressing it asks the host for the workload by its key, with the identity and the selector of its record and nothing else', () => {
    expect(definition.type).toBe(key);
    const { forward, record, entries, press } = mount(kase, workload(ready));
    expect(entries()).toEqual([{ id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) }]);
    forward.mockReturnValue(new Promise(() => undefined));
    press(0);
    expect(forward).toHaveBeenCalledTimes(1);
    // Exactly these members. The body holds neither the template nor the uid, so that it is far under what the host takes and names nothing the reference could disagree with; the port is the container's, which the forwarder uses as it is.
    expect(forward).toHaveBeenCalledWith({
      resourceId: 'cart-api',
      resourceKey: key,
      reference: record.record.reference,
      resourceData: jsonToValue({ metadata: { name: 'cart-api', namespace: 'checkout' }, spec: { selector: { matchLabels: { app: 'cart-api' } } } }),
      remotePort: 8080,
      protocol: 'TCP',
    });
  });

  it('offers a submenu of the ports for a template that declares several, and groups them by container when it has several', () => {
    const several = mount(kase, workload(ready, template({ name: 'app', ports: [{ name: 'http', containerPort: 8080 }, { containerPort: 9090 }] })));
    expect(several.entries()).toEqual([
      {
        id: 'forward-port',
        label: 'Forward port',
        items: [
          { kind: 'action', id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) },
          { kind: 'action', id: 'forward-port:1', label: 'Forward port 9090', disabled: false, onSelect: expect.any(Function) },
        ],
      },
    ]);
    cleanup();
    const grouped = mount(kase, workload(ready, template(APP, { name: 'proxy', ports: [{ name: 'admin', containerPort: 9901 }] }, { name: 'quiet' })));
    expect(grouped.entries()).toEqual([
      {
        id: 'forward-port',
        label: 'Forward port',
        items: [
          { kind: 'group', id: 'forward-port:container:app', label: 'app', items: [{ kind: 'action', id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) }] },
          { kind: 'group', id: 'forward-port:container:proxy', label: 'proxy', items: [{ kind: 'action', id: 'forward-port:1', label: 'Forward port 9901 (admin)', disabled: false, onSelect: expect.any(Function) }] },
        ],
      },
    ]);
    grouped.forward.mockReturnValue(new Promise(() => undefined));
    grouped.press(1);
    expect(grouped.forward).toHaveBeenCalledWith(expect.objectContaining({ resourceKey: key, remotePort: 9901 }));
  });

  it('names the container in the one entry of a template of several, as the Pod\'s page does', () => {
    const { entries } = mount(kase, workload(ready, template({ name: 'app' }, { name: 'proxy', ports: [{ name: 'admin', containerPort: 9901 }] })));
    expect(entries()).toEqual([{ id: 'forward-port:0', label: 'Forward port 9901 (admin) in proxy', disabled: false, onSelect: expect.any(Function) }]);
  });

  it('offers the port while its pods are not ready yet: the forwarder takes a pod that runs, ready or not', () => {
    expect(mount(kase, workload(unready)).entries()).toEqual([expect.objectContaining({ id: 'forward-port:0' })]);
  });

  it.each([
    ['a host that gave the page no ports member', workload(ready), { panel: { logs: { open: vi.fn() } } }, NO_PORTS],
    ['a host that gave the page no panel handle', workload(ready), { panel: undefined }, NO_PORTS],
    ['no current record of the workload: the page reads it again, or has lost it', workload(ready), { record: undefined }, `Forward port needs the current ${kind} in this connection.`],
    ['a selector of matchExpressions alone, which the host\'s forwarder refuses', workload(ready, { selector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['cart-api'] }] } }), {}, `This ${kind} has no selector labels to find its pods.`],
    ['no selector that finds Pods by labels', workload(ready, { selector: {} }), {}, `This ${kind} has no selector labels to find its pods.`],
    ['no port in its template', workload(ready, template({ name: 'app' })), {}, `This ${kind} declares no TCP port to forward.`],
    ['only ports that are not TCP, or of containers that are not regular', workload(ready, { template: { spec: { containers: [{ name: 'app', ports: [{ containerPort: 5353, protocol: 'UDP' }] }], initContainers: [{ name: 'init', ports: [{ containerPort: 1111 }] }] } } }), {}, `This ${kind} declares no TCP port to forward.`],
    ['no pod that runs', workload(idle), {}, `This ${kind} has no running pods to forward to.`],
    ['no status', { metadata: { name: 'cart-api', namespace: 'checkout' }, spec: workload({}).spec }, {}, `This ${kind} has no running pods to forward to.`],
  ])('says in the item why it cannot be pressed, for %s, and asks the host for nothing', (_, object, over, reason) => {
    const { forward, entries } = mount(kase, object, over);
    expect(entries()).toEqual([{ id: 'forward-port', label: 'Forward port…', onSelect: expect.any(Function), disabled: reason }]);
    act(() => {
      entries()[0]?.onSelect?.();
    });
    expect(forward).not.toHaveBeenCalled();
  });

  it('says the first reason it has, in the order the person can act on them: the host, the record, the selector, the ports, the pods', () => {
    const none = workload(idle, { selector: {}, ...template({ name: 'app' }) });
    expect(mount(kase, none, { panel: undefined, record: undefined }).entries()).toEqual([expect.objectContaining({ disabled: NO_PORTS })]);
    cleanup();
    expect(mount(kase, none, { record: undefined }).entries()).toEqual([expect.objectContaining({ disabled: `Forward port needs the current ${kind} in this connection.` })]);
    cleanup();
    expect(mount(kase, none).entries()).toEqual([expect.objectContaining({ disabled: `This ${kind} has no selector labels to find its pods.` })]);
    cleanup();
    expect(mount(kase, workload(idle, template({ name: 'app' }))).entries()).toEqual([expect.objectContaining({ disabled: `This ${kind} declares no TCP port to forward.` })]);
  });

  it('says in the header\'s operation slot that it is forwarding while the host works, and says what the host refused with in the host\'s own words', async () => {
    const { forward, hook, press } = mount(kase, workload(ready));
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    press(0);
    expect(hook.result.current.operation).toEqual({ title: 'Forward port 8080 of cart-api', state: 'running', text: 'Forwarding port 8080 of cart-api', progress: 'indeterminate' });
    await act(async () => {
      answer.reject(refusal('UNAVAILABLE', 'no running pods found matching selector "app=cart-api"'));
      await answer.promise.catch(() => undefined);
    });
    expect(hook.result.current.operation).toMatchObject({ state: 'failed', text: 'Port 8080 could not be forwarded. no running pods found matching selector "app=cart-api"' });
  });
});

describe('what counts as a pod a forward can reach', () => {
  const [, , daemonSet, , job] = CASES;

  it('is the pods of the nodes that hold one of a DaemonSet\'s pods, as its Logs has them: a pod on a node it is not meant to run on is a pod that runs', () => {
    if (daemonSet === undefined) throw new Error('the cases hold a DaemonSet');
    expect(mount(daemonSet, workload({ desiredNumberScheduled: 0, currentNumberScheduled: 0, numberMisscheduled: 1 })).entries()).toEqual([expect.objectContaining({ id: 'forward-port:0' })]);
  });

  it('is the pods a Job still runs and not the ones it finished: a finished Job has logs to read and nothing to forward to', () => {
    if (job === undefined) throw new Error('the cases hold a Job');
    for (const status of [{ succeeded: 1 }, { failed: 2 }, { succeeded: 1, failed: 1, terminating: 1 }]) {
      const { hook, entries } = mount(job, workload(status));
      expect(entries()).toEqual([expect.objectContaining({ id: 'forward-port', disabled: 'This Job has no running pods to forward to.' })]);
      expect(hook.result.current.actions.logs?.disabledReason).toBeUndefined();
      cleanup();
    }
  });
});
