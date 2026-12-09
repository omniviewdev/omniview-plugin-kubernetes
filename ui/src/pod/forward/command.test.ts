import type { MenuItem, PageHeaderMenuItem } from '@omniviewdev/kit';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PanelHostV1, PortForwardSessionV1 } from '../../contract/v1';
import { hostRecord } from '../../kinds/testing';
import { podDetail } from '../data/object';

import { declaredTcpPorts, usePodForward, type PodForwardInputs } from './command';

// The Forward port entries of a Pod's header: what the Pod declares and the host can forward, what pressing one asks of the host, and what the header's operation slot says while the host works and when it refuses. The panel
// handle is the host's (`ctx.panel`); here it is a recorder that answers when the test says. MOCK k8s-resource.js:560 puts `port-forward` in the Pod's menu, and k8s-forwards.js:27-36 (`declaredPorts`) reads the ports from
// `spec.containers[].ports[]` ({ name, containerPort, protocol }) and :217 keeps the TCP ones.

afterEach(cleanup);

const WEB = {
  metadata: { name: 'cart-api', namespace: 'checkout' },
  spec: { containers: [{ name: 'app', ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9090 }] }] },
  status: { phase: 'Running' },
};

/** One container, one port: the one entry that stays flat. */
const ONE = { ...WEB, spec: { containers: [{ name: 'app', ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }] }] } };

/** Two containers, three ports: the ports of each are the group of its container. A third container declares none. */
const SEVERAL = {
  metadata: { name: 'cart-api', namespace: 'checkout' },
  spec: {
    containers: [
      { name: 'app', ports: [{ name: 'http', containerPort: 8080 }] },
      { name: 'proxy', ports: [{ name: 'http', containerPort: 8080 }, { name: 'admin', containerPort: 9901 }] },
      { name: 'quiet' },
    ],
  },
  status: { phase: 'Running' },
};

type Forward = NonNullable<PanelHostV1['ports']>['forward'];

const session = (): PortForwardSessionV1 => ({ sessionId: 'session-1', localPort: 18080, localHost: '127.0.0.1', stop: vi.fn(async () => undefined) });

/** What the host's `PortForwardError` looks like to a page, which cannot import its class: an `Error` named for it, with the host's code and words. */
const refusal = (code: string, message: string): Error => Object.assign(new Error(message), { name: 'PortForwardError', code });

/** What can be pressed in the overflow menu to forward a port: an entry that runs, or an action of a submenu entry's items. */
type Action = { readonly id: string; readonly label: string; readonly disabled?: boolean | string | undefined; readonly onSelect: () => void };

/** What the overflow menu could run to forward a port, in the order it draws them: the entries that run, and the actions in the groups of a submenu entry. */
function actionsOf(entries: readonly PageHeaderMenuItem[]): readonly Action[] {
  const inside = (items: readonly MenuItem[]): Action[] => items.flatMap((item) => (item.kind === 'group' ? inside(item.items) : item.kind === 'action' ? [item] : []));
  return entries.flatMap((entry): Action[] => (entry.items === undefined ? [entry] : inside(entry.items)));
}

/** The hook on a Pod and on a panel handle whose `forward` is the recorder; `press` presses the action at an index in a user action of its own, as the kit's menu does. */
function mount(object: unknown = WEB, over: Partial<PodForwardInputs> = {}) {
  const record = hostRecord(object);
  const forward = vi.fn<Forward>();
  const panel: PanelHostV1 = { logs: { open: vi.fn() }, ports: { forward } };
  const props: PodForwardInputs = { panel, record, pod: podDetail(record), name: 'cart-api', ...over };
  const hook = renderHook((current: PodForwardInputs) => usePodForward(current), { initialProps: props });
  const press = (index: number) => {
    act(() => {
      actionsOf(hook.result.current.entries)[index]?.onSelect();
    });
  };
  return { forward, record, hook, press, props };
}

describe('declaredTcpPorts: what a Pod declares that the host can forward', () => {
  it('lists the TCP ports of the regular containers in the spec\'s order, and a port with no protocol is TCP, as the API defaults it', () => {
    const pod = podDetail(
      hostRecord({
        metadata: { name: 'cart-api', namespace: 'checkout' },
        spec: {
          containers: [
            { name: 'app', ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9090 }] },
            { name: 'sidecar', ports: [{ name: 'metrics', containerPort: 9102, protocol: 'TCP' }] },
          ],
        },
      }),
    );
    expect(declaredTcpPorts(pod)).toEqual([
      { container: 'app', port: 8080, name: 'http' },
      { container: 'app', port: 9090, name: undefined },
      { container: 'sidecar', port: 9102, name: 'metrics' },
    ]);
  });

  it('leaves out UDP and SCTP ports, the ports of init and debug containers, and a port that has no number', () => {
    const pod = podDetail(
      hostRecord({
        metadata: { name: 'cart-api', namespace: 'checkout' },
        spec: {
          containers: [{ name: 'app', ports: [{ name: 'dns', containerPort: 5353, protocol: 'UDP' }, { name: 'sig', containerPort: 9999, protocol: 'SCTP' }, { name: 'nameless' }] }],
          initContainers: [{ name: 'init', ports: [{ containerPort: 1111 }] }],
          ephemeralContainers: [{ name: 'debug', ports: [{ containerPort: 2222 }] }],
        },
      }),
    );
    expect(declaredTcpPorts(pod)).toEqual([]);
  });

  it('lists nothing for a Pod with no containers or containers with no ports', () => {
    expect(declaredTcpPorts(podDetail(hostRecord({ metadata: { name: 'bare', namespace: 'n' } })))).toEqual([]);
    expect(declaredTcpPorts(podDetail(hostRecord({ metadata: { name: 'quiet', namespace: 'n' }, spec: { containers: [{ name: 'app' }] } })))).toEqual([]);
  });
});

describe('usePodForward: the entries of the overflow menu', () => {
  it('has one flat entry for a Pod that declares one TCP port, labelled with its number and its name, that acts and so has no ellipsis', () => {
    const { hook } = mount(ONE);
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) }]);
  });

  it('has ONE submenu entry for several ports, with an action for each declared TCP port, labelled with its number and its name when it has one', () => {
    const { hook } = mount();
    const { entries } = hook.result.current;
    expect(entries).toEqual([
      {
        id: 'forward-port',
        label: 'Forward port',
        items: [
          { kind: 'action', id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) },
          { kind: 'action', id: 'forward-port:1', label: 'Forward port 9090', disabled: false, onSelect: expect.any(Function) },
        ],
      },
    ]);
    // An entry with items and no onSelect is the kit's submenu row: it has nothing to run itself.
    expect(entries[0]).not.toHaveProperty('onSelect');
  });

  it('groups the ports by container when the Pod has several, in the spec\'s order, a group for each that declares one and named for it: the labels no longer say the container', () => {
    const { hook } = mount(SEVERAL);
    expect(hook.result.current.entries).toEqual([
      {
        id: 'forward-port',
        label: 'Forward port',
        items: [
          {
            kind: 'group',
            id: 'forward-port:container:app',
            label: 'app',
            items: [{ kind: 'action', id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) }],
          },
          {
            kind: 'group',
            id: 'forward-port:container:proxy',
            label: 'proxy',
            items: [
              { kind: 'action', id: 'forward-port:1', label: 'Forward port 8080 (http)', disabled: false, onSelect: expect.any(Function) },
              { kind: 'action', id: 'forward-port:2', label: 'Forward port 9901 (admin)', disabled: false, onSelect: expect.any(Function) },
            ],
          },
        ],
      },
    ]);
  });

  it('keeps the one entry of a Pod of several containers flat, and names its container as it did', () => {
    const { hook } = mount({ ...SEVERAL, spec: { containers: [{ name: 'app' }, { name: 'proxy', ports: [{ name: 'admin', containerPort: 9901 }] }] } });
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 9901 (admin) in proxy', disabled: false, onSelect: expect.any(Function) }]);
  });

  it('has no entry for a Pod that declares no TCP port', () => {
    expect(mount({ ...WEB, spec: { containers: [{ name: 'app', ports: [{ containerPort: 5353, protocol: 'UDP' }] }] } }).hook.result.current.entries).toEqual([]);
    expect(mount({ ...WEB, spec: { containers: [{ name: 'app' }] } }).hook.result.current.entries).toEqual([]);
  });

  it('has no entry for a Pod that is not running: there is nothing to forward to (the mock\'s "<name> isn\'t running.")', () => {
    expect(mount({ ...WEB, status: { phase: 'Pending' } }).hook.result.current.entries).toEqual([]);
    expect(mount({ ...WEB, status: {} }).hook.result.current.entries).toEqual([]);
  });

  it('has no entry on a host that gave the page no ports member: it could only refuse', () => {
    const { record } = mount();
    const bare = renderHook((props: PodForwardInputs) => usePodForward(props), { initialProps: { panel: { logs: { open: vi.fn() } }, record, pod: podDetail(record), name: 'cart-api' } });
    expect(bare.result.current.entries).toEqual([]);
    const none = renderHook((props: PodForwardInputs) => usePodForward(props), { initialProps: { panel: undefined, record, pod: podDetail(record), name: 'cart-api' } });
    expect(none.result.current.entries).toEqual([]);
    expect(none.result.current.operation).toBeUndefined();
  });

  it('has no entry while the Pod is not there to read', () => {
    const { hook } = mount(WEB, { pod: undefined, record: undefined });
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.operation).toBeUndefined();
  });

  it('keeps the same entries while its inputs do not change, so that an unrelated render does not rebuild an open menu', () => {
    const { hook, props } = mount(SEVERAL);
    const first = hook.result.current.entries;
    hook.rerender({ ...props });
    expect(hook.result.current.entries).toBe(first);
  });
});

describe('usePodForward: pressing an entry', () => {
  it('asks the host in the press itself, with the Pod\'s reference and the port and nothing else: nothing is awaited before the call, so the user action that made the press is the one the host reads', () => {
    const { forward, record, press } = mount();
    forward.mockReturnValue(new Promise(() => undefined));
    press(1);
    expect(forward).toHaveBeenCalledTimes(1);
    // Exactly these members: no body (a Pod's can be larger than the host takes, and the forwarder reads the name and the namespace of the reference), and no local port (the host takes a free one).
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:/pods', reference: record.record.reference, remotePort: 9090, protocol: 'TCP' });
  });

  it('says it is forwarding while the host works, in the header\'s operation slot, and offers nothing to press: one call is under way at a time', () => {
    const { forward, hook, press } = mount();
    expect(hook.result.current.operation).toBeUndefined();
    forward.mockReturnValue(new Promise(() => undefined));
    press(0);
    expect(hook.result.current.operation).toEqual({ title: 'Forward port 8080 of cart-api', state: 'running', text: 'Forwarding port 8080 of cart-api', progress: 'indeterminate' });
    expect(actionsOf(hook.result.current.entries).map((entry) => entry.disabled)).toEqual(['Waiting for the host to forward port 8080', 'Waiting for the host to forward port 8080']);
  });

  it('presses the one flat entry of a Pod that declares one port as it presses the action of a submenu, and gives it the same reason while the host works', () => {
    const { forward, hook, record, press } = mount(ONE);
    forward.mockReturnValue(new Promise(() => undefined));
    press(0);
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:/pods', reference: record.record.reference, remotePort: 8080, protocol: 'TCP' });
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 8080 (http)', disabled: 'Waiting for the host to forward port 8080', onSelect: expect.any(Function) }]);
  });

  it('leaves the slot at rest once the host has answered, and the entries can be pressed again: the Ports tool is the host\'s answer', async () => {
    const { forward, hook, press } = mount();
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    press(0);
    await act(async () => {
      answer.resolve(session());
      await answer.promise;
    });
    expect(hook.result.current.operation).toBeUndefined();
    expect(actionsOf(hook.result.current.entries).map((entry) => entry.disabled)).toEqual([false, false]);
  });

  it('says what the host refused with in the host\'s own words, as a failed operation the person can dismiss, and not a word it guessed', async () => {
    const { forward, hook, press } = mount();
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    press(0);
    await act(async () => {
      answer.reject(refusal('FORBIDDEN', 'A forward can only be started from a user action: a click or a key press.'));
      await answer.promise.catch(() => undefined);
    });
    const { operation } = hook.result.current;
    expect(operation).toMatchObject({ title: 'Forward port 8080 of cart-api', state: 'failed', text: 'Port 8080 could not be forwarded. A forward can only be started from a user action: a click or a key press.' });
    expect(operation).not.toHaveProperty('progress');
    expect(actionsOf(hook.result.current.entries).map((entry) => entry.disabled)).toEqual([false, false]);
    act(() => {
      operation?.onDismiss?.();
    });
    expect(hook.result.current.operation).toBeUndefined();
  });

  it('says its own words, and not the text of the rejection, for one that is not the host\'s typed error', async () => {
    const { forward, hook, press } = mount();
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    press(0);
    await act(async () => {
      answer.reject(new TypeError('forward is not a function'));
      await answer.promise.catch(() => undefined);
    });
    expect(hook.result.current.operation).toMatchObject({ state: 'failed', text: 'Port 8080 could not be forwarded. The host could not start the forward.' });
  });

  it('forwards again after a refusal: the next press replaces the failed record with the running one', async () => {
    const { forward, hook, press } = mount();
    const first = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValueOnce(first.promise);
    forward.mockReturnValueOnce(new Promise(() => undefined));
    press(0);
    await act(async () => {
      first.reject(refusal('UNAVAILABLE', 'The source is unavailable.'));
      await first.promise.catch(() => undefined);
    });
    expect(hook.result.current.operation?.state).toBe('failed');
    press(1);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(hook.result.current.operation).toMatchObject({ state: 'running', text: 'Forwarding port 9090 of cart-api' });
  });
});

// The Containers tab has a Forward button on each port of a container: the page's command, asked for one port of one container. It is the entry of that port in the overflow menu, and says what the entry says while the host works.
describe('usePodForward: the Forward button of one port', () => {
  it('asks the host in the press itself, for the container\'s port, with the Pod\'s reference and nothing else, as the entry of that port does', () => {
    const { forward, record, hook } = mount(SEVERAL);
    forward.mockReturnValue(new Promise(() => undefined));
    const action = hook.result.current.port('proxy', 9901);
    expect(action?.disabledReason).toBeUndefined();
    act(() => {
      action?.onSelect();
    });
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:/pods', reference: record.record.reference, remotePort: 9901, protocol: 'TCP' });
  });

  it('tells the number of one container from the same number of another: the port is of its container', () => {
    const { hook } = mount(SEVERAL);
    expect(hook.result.current.port('app', 8080)).toBeDefined();
    expect(hook.result.current.port('proxy', 8080)).toBeDefined();
    expect(hook.result.current.port('quiet', 8080)).toBeUndefined();
  });

  it('is none for what the host does not forward: a UDP or SCTP port, a port the container does not declare, the port of an init or a debug container, a container the Pod does not have', () => {
    const { hook } = mount({
      metadata: { name: 'cart-api', namespace: 'checkout' },
      spec: {
        containers: [{ name: 'app', ports: [{ name: 'dns', containerPort: 5353, protocol: 'UDP' }, { name: 'sig', containerPort: 9999, protocol: 'SCTP' }, { containerPort: 8080 }] }],
        initContainers: [{ name: 'init', ports: [{ containerPort: 1111 }] }],
        ephemeralContainers: [{ name: 'debug', ports: [{ containerPort: 2222 }] }],
      },
      status: { phase: 'Running' },
    });
    const { port } = hook.result.current;
    expect(port('app', 5353)).toBeUndefined();
    expect(port('app', 9999)).toBeUndefined();
    expect(port('app', 7777)).toBeUndefined();
    expect(port('init', 1111)).toBeUndefined();
    expect(port('debug', 2222)).toBeUndefined();
    expect(port('nowhere', 8080)).toBeUndefined();
    expect(port('app', 8080)).toBeDefined();
  });

  it('is none for a Pod that is not running, on a host that gave the page no ports member, and while the Pod is not there: the entries have none either', () => {
    expect(mount({ ...WEB, status: { phase: 'Pending' } }).hook.result.current.port('app', 8080)).toBeUndefined();
    const { record } = mount();
    const bare = renderHook((props: PodForwardInputs) => usePodForward(props), { initialProps: { panel: { logs: { open: vi.fn() } }, record, pod: podDetail(record), name: 'cart-api' } });
    expect(bare.result.current.port('app', 8080)).toBeUndefined();
    const none = renderHook((props: PodForwardInputs) => usePodForward(props), { initialProps: { panel: undefined, record, pod: podDetail(record), name: 'cart-api' } });
    expect(none.result.current.port('app', 8080)).toBeUndefined();
    expect(mount(WEB, { pod: undefined, record: undefined }).hook.result.current.port('app', 8080)).toBeUndefined();
  });

  it('says it waits for the host, for every port, while one forward is under way, and can be pressed again once the host has answered', async () => {
    const { forward, hook } = mount(SEVERAL);
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    act(() => {
      hook.result.current.port('app', 8080)?.onSelect();
    });
    expect(hook.result.current.port('app', 8080)?.disabledReason).toBe('Waiting for the host to forward port 8080');
    expect(hook.result.current.port('proxy', 9901)?.disabledReason).toBe('Waiting for the host to forward port 8080');
    await act(async () => {
      answer.resolve(session());
      await answer.promise;
    });
    expect(hook.result.current.port('proxy', 9901)?.disabledReason).toBeUndefined();
  });
});
