import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { actionsOf, panelOf, startForward } from '../../forward/forward.testing';
import { hostRecord } from '../../kinds/testing';
import { podDetail } from '../data/object';

import { usePodForward, type PodForwardInputs } from './command';

// The Forward port entries of a Pod's header: what is the Pod's of them. The entries, what pressing one asks of the host and what the header's operation slot says are `useForward`'s, for every kind (`../../forward/useForward.test.ts`); the ports a spec
// declares are `tcpPortsOf`'s (`../../forward/ports.test.ts`). What the Pod adds is that it must run, that its containers are grouped when it has several, and that its forwarder takes the Pod by its key and its reference alone. The panel handle is the
// host's (`ctx.panel`); here it is a recorder that answers when the test says. MOCK k8s-resource.js:560 puts `port-forward` in the Pod's menu, and k8s-forwards.js:27-36 (`declaredPorts`) reads the ports from `spec.containers[].ports[]`
// ({ name, containerPort, protocol }) and :217 keeps the TCP ones.

afterEach(cleanup);

const WEB = {
  metadata: { name: 'cart-api', namespace: 'checkout' },
  spec: { containers: [{ name: 'app', ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9090 }] }] },
  status: { phase: 'Running' },
};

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

/** The hook on a Pod and on a panel handle whose `forward` is the recorder; `press` presses the action at an index in a user action of its own, as the kit's menu does. */
function mount(object: unknown = WEB, over: Partial<PodForwardInputs> = {}) {
  const record = hostRecord(object);
  const { forward, panel } = panelOf();
  const props: PodForwardInputs = { plugin: 'kubernetes', panel, record, pod: podDetail(record), name: 'cart-api', ...over };
  const hook = renderHook((current: PodForwardInputs) => usePodForward(current), { initialProps: props });
  const press = (index: number) => {
    act(() => {
      actionsOf(hook.result.current.entries)[index]?.onSelect();
    });
    startForward(hook.result.current.dialog);
  };
  return { forward, record, hook, press, props };
}

describe('usePodForward: the entries of the overflow menu', () => {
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
            items: [{ kind: 'action', id: 'forward-port:0', label: 'Forward port 8080 (http)…', disabled: false, onSelect: expect.any(Function) }],
          },
          {
            kind: 'group',
            id: 'forward-port:container:proxy',
            label: 'proxy',
            items: [
              { kind: 'action', id: 'forward-port:1', label: 'Forward port 8080 (http)…', disabled: false, onSelect: expect.any(Function) },
              { kind: 'action', id: 'forward-port:2', label: 'Forward port 9901 (admin)…', disabled: false, onSelect: expect.any(Function) },
            ],
          },
        ],
      },
    ]);
  });

  it('keeps the one entry of a Pod of several containers flat, and names its container as it did', () => {
    const { hook } = mount({ ...SEVERAL, spec: { containers: [{ name: 'app' }, { name: 'proxy', ports: [{ name: 'admin', containerPort: 9901 }] }] } });
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 9901 (admin) in proxy…', disabled: false, onSelect: expect.any(Function) }]);
  });

  it('has no entry for a Pod that is not running: there is nothing to forward to (the mock\'s "<name> isn\'t running.")', () => {
    expect(mount({ ...WEB, status: { phase: 'Pending' } }).hook.result.current.entries).toEqual([]);
    expect(mount({ ...WEB, status: {} }).hook.result.current.entries).toEqual([]);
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
    // Exactly these members: no body (a Pod's can be larger than the host takes, and the forwarder reads the name and the namespace of the reference), and no local port while the field is empty (the host takes a free one).
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:/pods', reference: record.record.reference, remotePort: 9090, protocol: 'TCP' });
    expect(Object.keys(forward.mock.calls[0]?.[0] ?? {}).sort()).toEqual(['protocol', 'reference', 'remotePort', 'resourceId', 'resourceKey']);
  });
});

// The Containers tab has a Forward button on each port of a container: the page's command, asked for one port of one container, which is `useForward`'s. It is the entry of that port in the overflow menu, so a Pod that does not run has none.
describe('usePodForward: the Forward button of one port', () => {
  it('is none for a Pod that is not running, and while the Pod is not there: the entries have none either', () => {
    expect(mount({ ...WEB, status: { phase: 'Pending' } }).hook.result.current.port('app', 8080)).toBeUndefined();
    expect(mount(WEB, { pod: undefined, record: undefined }).hook.result.current.port('app', 8080)).toBeUndefined();
  });
});
