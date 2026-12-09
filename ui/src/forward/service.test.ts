import { jsonToValue } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PortForwardSessionV1 } from '../contract/v1';
import type { KindActionsInput } from '../kinds/definition';
import { serviceDefinition } from '../kinds/services/definition';
import { hostRecord } from '../kinds/testing';

import { inside, panelOf, refusal, session } from './forward.testing';

// The Forward port of a Service's page: the header's primary command, which the layout has (`serviceCommands`). The Service's definition wires the hook (`detail.useActions`), so what is under test is what the page gives the header: for one port a
// command that forwards it, for several a command that is a menu button of the ports (the kit's `PageHeaderCommand.menu`), and for none a command that says why it cannot. What pressing it asks of the host is the Service's own key, the Service's port
// and the part of its record the host's workload forwarder reads: the selector that finds the Pods, and the ports it maps to the Pods' (the forwarder takes the `targetPort` of the entry whose `port` is the one asked for, a number or the name of a
// container's port). The entries and the operation are `useForward`'s (`./useForward.test.ts`).

afterEach(cleanup);

const META = { name: 'cart-api', namespace: 'checkout' };
const HTTP = { name: 'http', protocol: 'TCP', port: 80, targetPort: 8080 };
const HTTPS = { name: 'https', port: 443, targetPort: 'https-web' };

/** A Service as the cluster serves it: a selector that finds its Pods by labels, and the ports given. `spec` replaces members of the spec. */
const service = (ports: readonly object[] = [HTTP], spec: Record<string, unknown> = {}) => ({
  metadata: { ...META, uid: 'u-1' },
  spec: { type: 'ClusterIP', clusterIP: '10.0.0.7', selector: { app: 'cart-api' }, ports, ...spec },
});

const NO_PORTS = 'This version of Omniview cannot forward ports here.';

/** The hook of the Service's page on a record and on a panel handle whose `forward` is the recorder. */
function mount(object: unknown = service(), over: Partial<KindActionsInput> = {}) {
  const useActions = serviceDefinition.detail?.useActions;
  if (useActions === undefined) {
    throw new Error('the Service has no commands that do something');
  }

  const { forward, panel } = panelOf();
  const record = hostRecord(object, undefined, 'k8s:/services');
  const base: KindActionsInput = {
    page: 'service',
    name: 'cart-api',
    panel,
    settings: undefined,
    connection: 'kind-a',
    record,
    plugin: 'kubernetes',
    route: { page: 'service', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } },
    namespace: 'checkout',
    scope: 'kind-a',
  };
  const hook = renderHook((props: KindActionsInput) => useActions(props), { initialProps: { ...base, ...over } });
  const command = () => hook.result.current.actions['forward-port'];
  return { forward, record, hook, command };
}

describe('the Forward port command of a Service\'s page, for one port', () => {
  it('is the one command that does something, and pressing it asks the host for the Service by its key, its port and the part of its record the forwarder reads', () => {
    const { forward, record, hook, command } = mount();
    expect(Object.keys(hook.result.current.actions)).toEqual(['forward-port']);
    expect(hook.result.current.menu).toBeUndefined();
    expect(command()).toEqual({ onSelect: expect.any(Function) });
    forward.mockReturnValue(new Promise(() => undefined));
    act(() => {
      command()?.onSelect();
    });
    expect(forward).toHaveBeenCalledTimes(1);
    // Exactly these members. The port is the Service's, the one its clients dial (80), and not the Pods' (8080): the forwarder maps it through the ports in the body, which hold the exact numbers and the name a `targetPort` may be.
    expect(forward).toHaveBeenCalledWith({
      resourceId: 'cart-api',
      resourceKey: 'k8s:/services',
      reference: record.record.reference,
      resourceData: jsonToValue({ metadata: META, spec: { selector: { app: 'cart-api' }, ports: [HTTP] } }),
      remotePort: 80,
      protocol: 'TCP',
    });
  });

  it('says it waits for the host while the host works, as its reason, and says it is forwarding in the header\'s operation slot', () => {
    const { forward, hook, command } = mount();
    forward.mockReturnValue(new Promise(() => undefined));
    act(() => {
      command()?.onSelect();
    });
    expect(command()?.disabledReason).toBe('Waiting for the host to forward port 80');
    expect(hook.result.current.operation).toEqual({ title: 'Forward port 80 of cart-api', state: 'running', text: 'Forwarding port 80 of cart-api', progress: 'indeterminate' });
  });

  it('is at rest once the host has answered, and says what the host refused with in the host\'s own words: the Pods the Service reaches are the host\'s to find, and a Service whose Pods do not run is refused there', async () => {
    const { forward, hook, command } = mount();
    const first = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValueOnce(first.promise);
    act(() => {
      command()?.onSelect();
    });
    await act(async () => {
      first.reject(refusal('UNAVAILABLE', 'no running pods found matching selector "app=cart-api"'));
      await first.promise.catch(() => undefined);
    });
    expect(hook.result.current.operation).toMatchObject({ state: 'failed', text: 'Port 80 could not be forwarded. no running pods found matching selector "app=cart-api"' });
    expect(command()?.disabledReason).toBeUndefined();
    const second = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValueOnce(second.promise);
    act(() => {
      command()?.onSelect();
    });
    await act(async () => {
      second.resolve(session());
      await second.promise;
    });
    expect(hook.result.current.operation).toBeUndefined();
  });
});

describe('the Forward port command of a Service\'s page, for several ports', () => {
  const SEVERAL = service([HTTP, HTTPS, { name: 'dns', protocol: 'UDP', port: 53 }]);

  it('is a menu button of the TCP ports, by the number the Service serves and its name, and does nothing when pressed itself: the person chooses the port', () => {
    const { forward, hook, command } = mount(SEVERAL);
    expect(command()).toEqual({
      onSelect: expect.any(Function),
      menu: [
        { kind: 'action', id: 'forward-port:0', label: 'Forward port 80 (http)', disabled: false, onSelect: expect.any(Function) },
        { kind: 'action', id: 'forward-port:1', label: 'Forward port 443 (https)', disabled: false, onSelect: expect.any(Function) },
      ],
    });
    expect(command()?.disabledReason).toBeUndefined();
    act(() => {
      command()?.onSelect();
    });
    expect(forward).not.toHaveBeenCalled();
    expect(hook.result.current.operation).toBeUndefined();
  });

  it('forwards the port that is chosen: the Service\'s own port, with the whole of the ports in the body, so that the forwarder finds the one asked for', () => {
    const { forward, record, command } = mount(SEVERAL);
    forward.mockReturnValue(new Promise(() => undefined));
    act(() => {
      inside(command()?.menu ?? [])[1]?.onSelect();
    });
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith({
      resourceId: 'cart-api',
      resourceKey: 'k8s:/services',
      reference: record.record.reference,
      resourceData: jsonToValue({ metadata: META, spec: { selector: { app: 'cart-api' }, ports: [HTTP, HTTPS, { name: 'dns', protocol: 'UDP', port: 53 }] } }),
      remotePort: 443,
      protocol: 'TCP',
    });
  });

  it('says the ports wait for the host while it works, in the menu, and leaves the button to open it', () => {
    const { forward, hook, command } = mount(SEVERAL);
    forward.mockReturnValue(new Promise(() => undefined));
    act(() => {
      inside(command()?.menu ?? [])[0]?.onSelect();
    });
    expect(command()?.disabledReason).toBeUndefined();
    expect(inside(command()?.menu ?? []).map((action) => action.disabled)).toEqual(['Waiting for the host to forward port 80', 'Waiting for the host to forward port 80']);
    expect(hook.result.current.operation).toMatchObject({ state: 'running', text: 'Forwarding port 80 of cart-api' });
  });
});

describe('the Forward port command of a Service\'s page, when it cannot be pressed', () => {
  it.each([
    ['a host that gave the page no ports member', service(), { panel: { logs: { open: vi.fn() } } }, NO_PORTS],
    ['a host that gave the page no panel handle', service(), { panel: undefined }, NO_PORTS],
    ['no current record of the Service: the page reads it again, or has lost it', service(), { record: undefined }, 'Forward port needs the current Service in this connection.'],
    ['an ExternalName Service, which is a name the cluster resolves and has no pod', service([HTTP], { type: 'ExternalName', externalName: 'db.example.com', selector: {} }), {}, 'An ExternalName Service has no pods to forward to.'],
    ['no selector: its endpoints are kept by hand, and there is no pod to find', { metadata: META, spec: { type: 'ClusterIP', ports: [HTTP] } }, {}, 'This Service has no selector labels to find its pods.'],
    ['a selector with no labels, which the forwarder would take any Pod of the namespace for', service([HTTP], { selector: {} }), {}, 'This Service has no selector labels to find its pods.'],
    ['no port', service([]), {}, 'This Service declares no TCP port to forward.'],
    ['only ports that are not TCP', service([{ name: 'dns', protocol: 'UDP', port: 53 }, { name: 'sig', protocol: 'SCTP', port: 9999 }]), {}, 'This Service declares no TCP port to forward.'],
  ])('says why, as the command\'s reason, for %s, with no menu to open, and asks the host for nothing', (_, object, over, reason) => {
    const { forward, hook, command } = mount(object, over);
    expect(command()).toEqual({ onSelect: expect.any(Function), disabledReason: reason });
    act(() => {
      command()?.onSelect();
    });
    expect(forward).not.toHaveBeenCalled();
    expect(hook.result.current.operation).toBeUndefined();
  });

  it('says the first reason it has, in the order the person can act on them: the host, the record, what the Service is, the selector, the ports', () => {
    const none = service([], { type: 'ExternalName', selector: {} });
    expect(mount(none, { panel: undefined, record: undefined }).command()?.disabledReason).toBe(NO_PORTS);
    cleanup();
    expect(mount(none, { record: undefined }).command()?.disabledReason).toBe('Forward port needs the current Service in this connection.');
    cleanup();
    expect(mount(none).command()?.disabledReason).toBe('An ExternalName Service has no pods to forward to.');
    cleanup();
    expect(mount(service([], { selector: {} })).command()?.disabledReason).toBe('This Service has no selector labels to find its pods.');
    cleanup();
    expect(mount(service([])).command()?.disabledReason).toBe('This Service declares no TCP port to forward.');
  });
});
