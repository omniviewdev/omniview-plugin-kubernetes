import type { PortForwardSessionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { actionsOf, panelOf, refusal, session } from './forward.testing';
import type { ForwardPort } from './ports';
import { useForward, type ForwardCommand, type ForwardInputs } from './useForward';

// The Forward port entries of a resource's page, for every kind that has ports to forward: what the ports make of the overflow menu, what pressing one asks of the host, and what the header's operation slot says while the host works and when it refuses.
// The panel handle is the host's (`ctx.panel`); here it is a recorder that answers when the test says. What a kind adds to it (the ports it declares, the reasons it offers none, the body it sends) is the kind's own: the Pod's in `../pod/forward`,
// the workloads' in `./workload.test.ts` and the Service's in `./service.test.ts`. MOCK k8s-resource.js:560 puts `port-forward` in the menu of the page's header.

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn() }));

const callAction = vi.mocked(runtime.callAction);

/** What the plugin's backend says of the port that is typed. */
const computerSays = (state: 'free' | 'taken' | 'denied') => callAction.mockResolvedValue(jsonToValue({ state }));

beforeEach(() => computerSays('free'));
afterEach(() => {
  cleanup();
  callAction.mockReset();
});

/** One container, one port: the one entry that stays flat. */
const ONE: readonly ForwardPort[] = [{ container: 'app', port: 8080, name: 'http' }];

/** Two ports of one container, the second with no name. */
const TWO: readonly ForwardPort[] = [{ container: 'app', port: 8080, name: 'http' }, { container: 'app', port: 9090, name: undefined }];

/** Three ports of two containers: the ports of each are the group of its container. */
const THREE: readonly ForwardPort[] = [
  { container: 'app', port: 8080, name: 'http' },
  { container: 'proxy', port: 8080, name: 'http' },
  { container: 'proxy', port: 9901, name: 'admin' },
];

/** What a Service serves: ports of no container. */
const SERVED: readonly ForwardPort[] = [{ port: 80, name: 'http' }, { port: 443, name: 'https' }];

/** The hook on a record and on a panel handle whose `forward` is the recorder, with its dialog on the page. `open` presses the action at an index, as the kit's menu does, and `start` presses the dialog's command; `press` does both, which is a forward to a free port. */
function mount(declared: readonly ForwardPort[] = TWO, over: Partial<ForwardInputs> = {}) {
  const record = hostRecord({ metadata: { name: 'cart-api', namespace: 'checkout', uid: 'u-1' } }, undefined, 'k8s:apps/deployments');
  const { forward, panel } = panelOf();
  const props: ForwardInputs = { plugin: 'kubernetes', panel, record, name: 'cart-api', resourceKey: 'k8s:apps/deployments', declared, ...over };
  const result = {} as { current: ForwardCommand };
  function Page(current: ForwardInputs) {
    result.current = useForward(current);
    return createElement('div', null, result.current.dialog);
  }

  const view = render(createElement(Page, props));
  const open = (index: number) => {
    act(() => {
      actionsOf(result.current.entries)[index]?.onSelect();
    });
  };
  const start = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Start forward' }));
  };
  const press = (index: number) => {
    open(index);
    start();
  };
  const type = async (text: string) => {
    await act(async () => {
      fireEvent.change(screen.getByRole('textbox', { name: 'Local port' }), { target: { value: text } });
    });
  };
  const rerender = (next: Partial<ForwardInputs>) => {
    view.rerender(createElement(Page, { ...props, ...next }));
  };

  return { forward, record, hook: { result }, open, start, press, type, rerender, props };
}

const startButton = () => screen.getByRole('button', { name: 'Start forward' });
const said = () => screen.getByRole('dialog').textContent;

describe('useForward: the entries of the overflow menu', () => {
  it('has one flat entry for one port, labelled with its number and its name, that acts and so has no ellipsis', () => {
    const { hook } = mount(ONE);
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 8080 (http)…', disabled: false, onSelect: expect.any(Function) }]);
  });

  it('has ONE submenu entry for several ports, with an action for each, labelled with its number and its name when it has one', () => {
    const { hook } = mount(TWO);
    const { entries } = hook.result.current;
    expect(entries).toEqual([
      {
        id: 'forward-port',
        label: 'Forward port',
        items: [
          { kind: 'action', id: 'forward-port:0', label: 'Forward port 8080 (http)…', disabled: false, onSelect: expect.any(Function) },
          { kind: 'action', id: 'forward-port:1', label: 'Forward port 9090…', disabled: false, onSelect: expect.any(Function) },
        ],
      },
    ]);
    // An entry with items and no onSelect is the kit's submenu row: it has nothing to run itself.
    expect(entries[0]).not.toHaveProperty('onSelect');
  });

  it('groups the ports by container when the resource has several, in the order of the ports, a group for each that declares one and named for it: the labels no longer say the container', () => {
    const { hook } = mount(THREE, { grouped: true });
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

  it('keeps the one entry of a resource of several containers flat, and names its container', () => {
    const { hook } = mount([{ container: 'proxy', port: 9901, name: 'admin' }], { grouped: true });
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 9901 (admin) in proxy…', disabled: false, onSelect: expect.any(Function) }]);
  });

  it('lists the ports of a Service, which are of no container, as it lists any, and in no group', () => {
    expect(mount([{ port: 80, name: 'http' }]).hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 80 (http)…', disabled: false, onSelect: expect.any(Function) }]);
    expect(mount(SERVED).hook.result.current.entries).toEqual([
      {
        id: 'forward-port',
        label: 'Forward port',
        items: [
          { kind: 'action', id: 'forward-port:0', label: 'Forward port 80 (http)…', disabled: false, onSelect: expect.any(Function) },
          { kind: 'action', id: 'forward-port:1', label: 'Forward port 443 (https)…', disabled: false, onSelect: expect.any(Function) },
        ],
      },
    ]);
  });

  it('has no entry for no port', () => {
    const { hook } = mount([]);
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.operation).toBeUndefined();
  });

  it('has no entry on a host that gave the page no ports member: it could only refuse', () => {
    const { props } = mount();
    const bare = renderHook((current: ForwardInputs) => useForward(current), { initialProps: { ...props, panel: { logs: { open: vi.fn() } } } });
    expect(bare.result.current.entries).toEqual([]);
    const none = renderHook((current: ForwardInputs) => useForward(current), { initialProps: { ...props, panel: undefined } });
    expect(none.result.current.entries).toEqual([]);
    expect(none.result.current.operation).toBeUndefined();
  });

  it('has no entry while the resource\'s record is not there', () => {
    const { hook } = mount(TWO, { record: undefined });
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.operation).toBeUndefined();
  });
});

describe('useForward: pressing an entry', () => {
  it('asks the host in the press itself, with the resource\'s key and reference and the port and nothing else: nothing is awaited before the call, so the user action that made the press is the one the host reads', () => {
    const { forward, record, press } = mount();
    forward.mockReturnValue(new Promise(() => undefined));
    press(1);
    expect(forward).toHaveBeenCalledTimes(1);
    const request = forward.mock.calls[0]?.[0];
    // Exactly these members: no local port while the field is empty (the host takes a free one), and no body for a forwarder that reads none.
    expect(request).toEqual({ resourceId: 'cart-api', resourceKey: 'k8s:apps/deployments', reference: record.record.reference, remotePort: 9090, protocol: 'TCP' });
    expect(Object.keys(request ?? {}).sort()).toEqual(['protocol', 'reference', 'remotePort', 'resourceId', 'resourceKey']);
  });

  it('sends the body the resource\'s forwarder reads, made from the record when the entry is pressed, and not when the page renders', () => {
    const body = jsonToValue({ metadata: { name: 'cart-api' }, spec: { selector: { matchLabels: { app: 'cart-api' } } } });
    const resourceData = vi.fn(() => body);
    const { forward, record, press } = mount(TWO, { resourceData });
    expect(resourceData).not.toHaveBeenCalled();
    forward.mockReturnValue(new Promise(() => undefined));
    press(0);
    expect(resourceData).toHaveBeenCalledTimes(1);
    expect(resourceData).toHaveBeenCalledWith(record);
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:apps/deployments', reference: record.record.reference, resourceData: body, remotePort: 8080, protocol: 'TCP' });
  });

  it('says it is forwarding in the header\'s operation slot once the dialog is closed on a host that still works, and offers nothing to press: one call is under way at a time', () => {
    const { forward, hook, press } = mount();
    expect(hook.result.current.operation).toBeUndefined();
    forward.mockReturnValue(new Promise(() => undefined));
    press(0);
    expect(hook.result.current.operation).toBeUndefined();
    expect(startButton()).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(hook.result.current.operation).toEqual({ title: 'Forward port 8080 of cart-api', state: 'running', text: 'Forwarding port 8080 of cart-api', progress: 'indeterminate' });
    expect(actionsOf(hook.result.current.entries).map((entry) => entry.disabled)).toEqual(['Waiting for the host to forward port 8080', 'Waiting for the host to forward port 8080']);
  });

  it('presses the one flat entry of a resource that declares one port as it presses the action of a submenu, and gives it the same reason while the host works', () => {
    const { forward, hook, record, press } = mount(ONE);
    forward.mockReturnValue(new Promise(() => undefined));
    press(0);
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:apps/deployments', reference: record.record.reference, remotePort: 8080, protocol: 'TCP' });
    expect(hook.result.current.entries).toEqual([{ id: 'forward-port:0', label: 'Forward port 8080 (http)…', disabled: 'Waiting for the host to forward port 8080', onSelect: expect.any(Function) }]);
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
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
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

  it('does not say that a port could not be forwarded where the host does not know what came of it', async () => {
    const { forward, press } = mount();
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    const words = 'The answer was lost, so the forward may be running. Look in Ports before you start it again.';
    forward.mockReturnValue(answer.promise);
    press(0);
    await act(async () => {
      answer.reject(Object.assign(refusal('UNKNOWN', words), { cause: new TypeError('Load failed') }));
      await answer.promise.catch(() => undefined);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(words);
    expect(said()).not.toContain('could not be forwarded');
    // The host answered, with an error that has no code of the contract: that try failed.
    const next = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(next.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Start forward' }));
    await act(async () => {
      next.reject(Object.assign(refusal('UNKNOWN', 'Restart the result.'), { cause: new Error('Restart the result.') }));
      await next.promise.catch(() => undefined);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Port 8080 could not be forwarded. Restart the result.');
    // A `TypeError` that has a cause of its own is one that the host worded, and no lost answer.
    const worded = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(worded.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Start forward' }));
    await act(async () => {
      worded.reject(Object.assign(refusal('UNKNOWN', 'Read the result again.'), { cause: new TypeError('Read the result again.', { cause: 'stale' }) }));
      await worded.promise.catch(() => undefined);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Port 8080 could not be forwarded. Read the result again.');
  });

  it('says its own words, and not the text of the rejection, for one that is not the host\'s typed error', async () => {
    const { forward, press } = mount();
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    press(0);
    await act(async () => {
      answer.reject(new TypeError('forward is not a function'));
      await answer.promise.catch(() => undefined);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Port 8080 could not be forwarded. The host could not start the forward.');
  });

  it('forwards again after a refusal: the next press replaces the failed record with the running one', async () => {
    const { forward, hook, press } = mount();
    const first = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValueOnce(first.promise);
    forward.mockReturnValueOnce(new Promise(() => undefined));
    press(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      first.reject(refusal('UNAVAILABLE', 'The source is unavailable.'));
      await first.promise.catch(() => undefined);
    });
    expect(hook.result.current.operation?.state).toBe('failed');
    press(1);
    expect(forward).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(hook.result.current.operation).toMatchObject({ state: 'running', text: 'Forwarding port 9090 of cart-api' });
  });
});

// The Containers tab has a Forward button on each port of a container: the page's command, asked for one port of one container. It is the entry of that port in the overflow menu, and says what the entry says while the host works.
describe('useForward: the Forward button of one port', () => {
  it('asks the host in the press itself, for the container\'s port, with the resource\'s key and reference and nothing else, as the entry of that port does', () => {
    const { forward, record, hook, start } = mount(THREE, { grouped: true });
    forward.mockReturnValue(new Promise(() => undefined));
    const action = hook.result.current.port('proxy', 9901);
    expect(action?.disabledReason).toBeUndefined();
    act(() => {
      action?.onSelect();
    });
    start();
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:apps/deployments', reference: record.record.reference, remotePort: 9901, protocol: 'TCP' });
  });

  it('tells the number of one container from the same number of another: the port is of its container', () => {
    const { hook } = mount(THREE, { grouped: true });
    expect(hook.result.current.port('app', 8080)).toBeDefined();
    expect(hook.result.current.port('proxy', 8080)).toBeDefined();
    expect(hook.result.current.port('quiet', 8080)).toBeUndefined();
  });

  it('is none for a port the list does not hold: a number the container does not declare, and a container with none', () => {
    const { hook } = mount(THREE, { grouped: true });
    expect(hook.result.current.port('app', 7777)).toBeUndefined();
    expect(hook.result.current.port('nowhere', 8080)).toBeUndefined();
  });

  it('is none on a host that gave the page no ports member, and while the resource\'s record is not there: the entries have none either', () => {
    const { props } = mount();
    const bare = renderHook((current: ForwardInputs) => useForward(current), { initialProps: { ...props, panel: { logs: { open: vi.fn() } } } });
    expect(bare.result.current.port('app', 8080)).toBeUndefined();
    const none = renderHook((current: ForwardInputs) => useForward(current), { initialProps: { ...props, panel: undefined } });
    expect(none.result.current.port('app', 8080)).toBeUndefined();
    expect(mount(TWO, { record: undefined }).hook.result.current.port('app', 8080)).toBeUndefined();
  });

  it('says it waits for the host, for every port, while one forward is under way, and can be pressed again once the host has answered', async () => {
    const { forward, hook, start } = mount(THREE, { grouped: true });
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    act(() => {
      hook.result.current.port('app', 8080)?.onSelect();
    });
    start();
    expect(hook.result.current.port('app', 8080)?.disabledReason).toBe('Waiting for the host to forward port 8080');
    expect(hook.result.current.port('proxy', 9901)?.disabledReason).toBe('Waiting for the host to forward port 8080');
    await act(async () => {
      answer.resolve(session());
      await answer.promise;
    });
    expect(hook.result.current.port('proxy', 9901)?.disabledReason).toBeUndefined();
  });
});

describe('useForward: the local port', () => {
  it('asks for it before anything is forwarded, empty and saying that empty is a free port', () => {
    const { forward, open } = mount();
    open(1);
    expect(screen.getByRole('dialog', { name: 'Forward port 9090 of cart-api' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Local port' })).toHaveValue('');
    expect(said()).not.toContain('Leave empty for a free port.');
    expect(forward).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(forward).not.toHaveBeenCalled();
  });

  it('forwards to the port that was typed, by the button or by Enter, and closes once the host has started it', async () => {
    for (const how of ['button', 'Enter'] as const) {
      const { forward, record, open, start, type } = mount(ONE);
      const answer = Promise.withResolvers<PortForwardSessionV1>();
      forward.mockReturnValue(answer.promise);
      open(0);
      await type('9000');
      if (how === 'button') {
        start();
      } else {
        fireEvent.keyDown(screen.getByRole('textbox', { name: 'Local port' }), { key: 'Enter' });
      }

      expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:apps/deployments', reference: record.record.reference, remotePort: 8080, localPort: 9000, protocol: 'TCP' });
      await act(async () => {
        answer.resolve(session());
        await answer.promise;
      });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      cleanup();
    }
  });

  it.each(['0', '65536', '99999'])('says that %s is no port and does not start', async (text) => {
    const { forward, open, start, type } = mount(ONE);
    open(0);
    await type(text);
    expect(said()).toContain('Use a port from 1 to 65535, or leave it empty.');
    expect(startButton()).toHaveAttribute('aria-disabled', 'true');
    start();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Local port' }), { key: 'Enter' });
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    ['taken', '8080', 'Port 8080 is already in use on this computer.'],
    ['denied', '80', 'Port 80 needs administrator rights here. Use 1024 or higher.'],
  ] as const)('says before the start that the port is %s, in this connection, and starts no forward to another one', async (state, text, words) => {
    computerSays(state);
    const { forward, record, open, start, type } = mount(ONE);
    open(0);
    await type(text);
    expect(callAction).toHaveBeenLastCalledWith(expect.objectContaining({ pluginID: 'kubernetes', request: { route: record.route, reference: record.record.reference, action: 'kubernetes.local-port.v1', input: jsonToValue({ port: Number(text) }) } }));
    expect(said()).toContain(words);
    start();
    expect(forward).not.toHaveBeenCalled();
    computerSays('free');
    await type('9000');
    expect(said()).not.toContain(words);
    expect(startButton()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('says nothing of a port the computer could not be asked about, and lets the host judge', async () => {
    callAction.mockRejectedValue(new Error('unsupported'));
    const { forward, open, start, type } = mount(ONE);
    forward.mockReturnValue(new Promise(() => undefined));
    open(0);
    await type('8080');
    expect(said()).not.toMatch(/in use|administrator/u);
    start();
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ localPort: 8080 }));
  });

  it('keeps the dialog with the refusal of the host, asks the computer again, and can be started with another port', async () => {
    const { forward, open, start, type } = mount(ONE);
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValueOnce(answer.promise).mockReturnValue(new Promise(() => undefined));
    open(0);
    await type('8080');
    start();
    computerSays('taken');
    await act(async () => {
      answer.reject(refusal('PROVIDER_ERROR', 'The provider could not complete the operation.'));
      await answer.promise.catch(() => undefined);
    });
    // The computer's word is the cause, and the host's, which names none, is not said beside it.
    expect(said()).toContain('Port 8080 is already in use on this computer.');
    expect(screen.queryByText(/provider could not/u)).not.toBeInTheDocument();
    computerSays('free');
    await type('8081');
    start();
    expect(forward).toHaveBeenLastCalledWith(expect.objectContaining({ localPort: 8081 }));
  });

  it('does not forward to another object of the same name than the one it was asked for', () => {
    const { forward, record, open, start, rerender } = mount(ONE);
    open(0);
    rerender({ record: { ...record, record: { ...record.record, reference: { ...record.record.reference, incarnation: 'u-2' } } } });
    expect(said()).toContain('cart-api was replaced. Close this and try again.');
    start();
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('useForward: after a port was wrong or a start refused', () => {
  const enter = async () => {
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Local port' }), { key: 'Enter' });
    });
  };

  it('asks the computer again on Enter and, where the port was freed, starts with that same press', async () => {
    computerSays('taken');
    const { forward, open, type } = mount(ONE);
    forward.mockReturnValue(new Promise(() => undefined));
    open(0);
    await type('8080');
    expect(said()).toContain('Port 8080 is already in use on this computer.');
    await enter();
    expect(forward).not.toHaveBeenCalled();
    expect(said()).toContain('Port 8080 is already in use on this computer.');
    computerSays('free');
    await enter();
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ localPort: 8080 }));
  });

  it('starts again with one Enter after the host refused a port that another program has let go, and says nothing of the old refusal', async () => {
    const { forward, open, start, type } = mount(ONE);
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValueOnce(answer.promise).mockReturnValue(new Promise(() => undefined));
    open(0);
    await type('8080');
    start();
    computerSays('taken');
    await act(async () => {
      answer.reject(refusal('PROVIDER_ERROR', 'The provider could not complete the operation.'));
      await answer.promise.catch(() => undefined);
    });
    computerSays('free');
    await enter();
    expect(forward).toHaveBeenCalledTimes(2);
    expect(said()).not.toContain('could not be forwarded');
  });

  it('takes the refusal of the host away once the field changes: it was of the port that is no longer typed', async () => {
    const { forward, open, start, type } = mount(ONE);
    const answer = Promise.withResolvers<PortForwardSessionV1>();
    forward.mockReturnValue(answer.promise);
    open(0);
    await type('9000');
    start();
    await act(async () => {
      answer.reject(refusal('UNAVAILABLE', 'The source is unavailable.'));
      await answer.promise.catch(() => undefined);
    });
    expect(said()).toContain('could not be forwarded');
    await type('9001');
    expect(said()).not.toContain('could not be forwarded');
  });
});
