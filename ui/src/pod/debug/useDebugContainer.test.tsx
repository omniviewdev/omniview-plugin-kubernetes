import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { jsonToValue, type ActionOutcome, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../../kinds/testing';

import { useDebugContainer, type DebugContainerCommand } from './useDebugContainer';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({
  ...(await load<typeof runtime>()),
  extensionRootOf: vi.fn(),
  callAction: vi.fn(),
  runAction: vi.fn(),
}));

const callAction = vi.mocked(runtime.callAction);
const runAction = vi.mocked(runtime.runAction);
const root = Object.freeze({}) as runtime.ExtensionRootV1;
const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const terminal = { open };

/** A Pod with two containers, the second waiting, and one that runs beside them. */
function pod({ uid = 'u-1', phase = 'Running', running = ['app', 'proxy'], annotations = {} as Record<string, string>, shares = {} as Record<string, boolean> } = {}) {
  const names = ['app', 'proxy', 'quiet'];
  const record = hostRecord({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'cart-api', namespace: 'checkout', uid, annotations },
    spec: { containers: names.map((name) => ({ name, image: 'cart:1' })), ...shares },
    status: {
      phase,
      containerStatuses: names.map((name) => ({ name, containerID: `containerd://${name}`, restartCount: 0, state: running.includes(name) ? { running: {} } : { waiting: {} } })),
    },
  });
  record.route.connection = 'kind-a';
  record.record.reference.incarnation = uid;
  return record;
}

const allowed = (add = true, shell = true) => callAction.mockResolvedValue(jsonToValue({ add, shell }));

beforeEach(() => {
  vi.mocked(runtime.extensionRootOf).mockReturnValue(root);
  open.mockResolvedValue(undefined);
  runAction.mockResolvedValue({ status: 'ok', value: jsonToValue({}) });
  allowed();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

type Inputs = { record: HostRecord | undefined; terminal: PanelHostV1['terminal'] };

function mount(record: HostRecord | undefined = pod(), over: Partial<Inputs> = {}) {
  const result = {} as { current: DebugContainerCommand };
  function Page(inputs: Inputs) {
    result.current = useDebugContainer({ plugin: 'kubernetes', ...inputs });
    return createElement('div', null, result.current.dialog);
  }

  const props = { record, terminal, ...over };
  const view = render(createElement(Page, props));
  const press = async () => {
    await act(async () => {
      result.current.button.onSelect();
    });
  };
  const start = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start debugging' }));
    });
  };
  const rerender = (next: Partial<Inputs>) => {
    view.rerender(createElement(Page, { ...props, ...next }));
  };

  return { result, press, start, rerender, record };
}

const said = () => screen.getByRole('dialog').textContent;
const image = () => screen.getByRole('textbox', { name: 'Image' });

describe('Debug container: the form', () => {
  it('asks for an image, with the old default, and the running container to inspect, and nothing the page knows', async () => {
    const { press } = mount();
    await press();
    expect(screen.getByRole('dialog', { name: 'Debug cart-api' })).toBeInTheDocument();
    expect(screen.getAllByRole('textbox')).toEqual([image()]);
    expect(image()).toHaveValue('busybox:1.37.0');
    const target = screen.getByRole('combobox', { name: 'Target container' });
    expect([...target.querySelectorAll('option')].map((option) => option.value)).toEqual(['app', 'proxy']);
    expect(target).toHaveValue('app');
    expect(said()).toContain('shares the Pod\u2019s network and sees its processes.');
    expect(said()).toContain('The debug container stays in the Pod until the Pod ends.');
    // Only the consequence that cannot be undone stands as text.
    expect(said()).not.toContain('A new container runs beside the target');
    expect(open).not.toHaveBeenCalled();
    expect(runAction).not.toHaveBeenCalled();
  });

  it('opens from a container with that container as the target, and has no button for one that does not run', async () => {
    const { result } = mount();
    expect(result.current.container('quiet')?.disabledReason).toBe('Debugging needs a running container.');
    expect(result.current.container('nowhere')).toBeUndefined();
    await act(async () => {
      result.current.container('proxy')?.onSelect();
    });
    expect(screen.getByRole('combobox', { name: 'Target container' })).toHaveValue('proxy');
  });

  it('starts nothing on Enter in the image: what it adds cannot be removed, so only the button does', async () => {
    const { press } = mount();
    await press();
    await act(async () => {
      for (const chord of [{}, { ctrlKey: true }, { metaKey: true }]) {
        fireEvent.keyDown(image(), { key: 'Enter', ...chord });
      }
    });
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Debug cart-api' })).toBeInTheDocument();
  });

  it('opens the terminal in the press, on the object on screen, and then adds the container it named', async () => {
    const order: string[] = [];
    open.mockImplementation(async () => {
      order.push('terminal');
    });
    runAction.mockImplementation(async () => {
      order.push('add');
      return { status: 'ok', value: jsonToValue({}) };
    });
    const { press, start, record } = mount();
    await press();
    fireEvent.change(image(), { target: { value: 'nicolaka/netshoot:v0.14' } });
    await start();
    expect(order).toEqual(['terminal', 'add']);
    const request = open.mock.calls[0]?.[0];
    const name = request?.params?.container ?? '';
    expect(name).toMatch(/^debugger-[0-9a-f]{8}$/u);
    const params = { container: name, containerID: 'pending', containerRestart: '0' };
    expect(request).toEqual({ record, route: { page: 'pod', params: { namespace: 'checkout', name: 'cart-api', ...params } }, params, title: `cart-api/${name}` });
    // "Start debugging" is the yes: the host asks nothing more.
    expect(runAction).toHaveBeenCalledWith({
      pluginID: 'kubernetes', reviewed: true,
      request: { route: record?.route, reference: record?.record.reference, action: 'debug-start', input: jsonToValue({ name, image: 'nicolaka/netshoot:v0.14', targetContainerName: 'app' }) },
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('adds no container when the host opens no terminal', async () => {
    open.mockRejectedValue(new Error('refused'));
    const { press, start, result: command } = mount();
    await press();
    await start();
    expect(runAction).not.toHaveBeenCalled();
    expect(command.current.operation).toMatchObject({ state: 'failed', text: 'The host could not open a terminal, so no debug container was added.' });
  });

  it.each([
    [{ status: 'error', code: 'FORBIDDEN', message: 'x' }, 'You may not add a debug container to this Pod.'],
    [{ status: 'error', code: 'CONFLICT', message: 'x' }, 'The Pod was replaced. Open it again to debug the new one.'],
    [{ status: 'error', code: 'NOT_FOUND', message: 'x' }, 'The Pod no longer exists.'],
    [{ status: 'error', code: 'INVALID_REQUEST', message: 'x' }, 'The cluster refused the debug container. Check the image name and the target container.'],
    [{ status: 'error', code: 'PROVIDER_ERROR', message: 'x' }, 'The debug container may not have been added. Check the Pod before you try again.'],
    [{ status: 'error', code: 'INVALID_INPUT', message: 'Admission webhook "no-debug" denied the request.' }, 'Admission webhook "no-debug" denied the request.'],
    [{ status: 'denied' }, 'The debug container was not added: it was not approved.'],
  ] as const)('says in plain words that %o added nothing it could confirm', async (outcome, words) => {
    runAction.mockResolvedValue(outcome as ActionOutcome);
    const { press, start, result: command, record } = mount();
    await press();
    await start();
    expect(command.current.operation).toMatchObject({ title: 'Debug container', state: 'failed', text: words });
    // The terminal that waits for the container is told that none is coming.
    const name = open.mock.calls[0]?.[0].params?.container ?? '';
    expect(callAction).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', request: { route: record?.route, reference: record?.record.reference, action: 'kubernetes.debug-cancel.v1', input: jsonToValue({ name }) } });
    act(() => {
      command.current.operation?.onDismiss?.();
    });
    expect(command.current.operation).toBeUndefined();
  });

  it('tells a waiting terminal when the person stopped the addition, and says nothing in the header', async () => {
    runAction.mockResolvedValue({ status: 'cancelled' } as ActionOutcome);
    const { press, start, result: command } = mount();
    await press();
    await start();
    expect(callAction).toHaveBeenLastCalledWith(expect.objectContaining({ request: expect.objectContaining({ action: 'kubernetes.debug-cancel.v1' }) }));
    expect(command.current.operation).toBeUndefined();
  });

  it.each(['', 'busy box', 'a'.repeat(513)])('does not start for the image %j', async (text) => {
    const { press, start } = mount();
    await press();
    fireEvent.change(image(), { target: { value: text } });
    expect(said()).toContain('Type an image name, with no spaces.');
    await start();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    [false, true, 'You may not add a debug container to this Pod: it needs update on pods/ephemeralcontainers.'],
    [true, false, 'You may not open a shell in this Pod: it needs create on pods/exec.'],
  ])('says before the start what the person may not do (add %s, shell %s)', async (add, shell, words) => {
    allowed(add, shell);
    const { press, start, record } = mount();
    await press();
    expect(callAction).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes', request: { route: record?.route, reference: record?.record.reference, action: 'kubernetes.debug-access.v1', input: jsonToValue({}) } }));
    expect(said()).toContain(words);
    await start();
    expect(open).not.toHaveBeenCalled();
  });

  it('says nothing of rights the cluster could not be asked about', async () => {
    callAction.mockRejectedValue(new Error('unsupported'));
    const { press, start } = mount();
    await press();
    expect(said()).not.toContain('may not');
    await start();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not add to a Pod that took the place of the one on screen', async () => {
    const { press, start, rerender } = mount();
    await press();
    rerender({ record: pod({ uid: 'u-2' }) });
    expect(said()).toContain('This Pod was replaced. Close this and try again.');
    await start();
    expect(open).not.toHaveBeenCalled();
    expect(runAction).not.toHaveBeenCalled();
  });
});

describe('Debug container: when it cannot be pressed', () => {
  it.each([
    ['no terminal', pod(), { terminal: undefined }, 'This version of Omniview cannot open a terminal.'],
    ['no current record', pod(), { record: undefined }, 'Debugging needs a verified, current Pod in this connection.'],
    ['no running container', pod({ running: [] }), {}, 'Debugging needs a running container.'],
    ['a static Pod', pod({ annotations: { 'kubernetes.io/config.mirror': 'x' } }), {}, 'A static Pod cannot be debugged.'],
  ] as const)('says why for %s', async (_, record, over, reason) => {
    const { result: command, press } = mount(record, over);
    expect(command.current.button).toMatchObject({ id: 'debug', label: 'Debug…', disabledReason: reason });
    await press();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Debug container: access', () => {
  const access = () => screen.getByRole('combobox', { name: 'Access' });
  const ROOT = 'Root in this Pod: full control of the target\u2019s files, processes and secrets, and of every container that shares its processes; can capture traffic.';

  it('is restricted unless the person chooses root, which says all it gives, and is then another action', async () => {
    const { press, start } = mount();
    await press();
    expect(access()).toHaveValue('restricted');
    expect(said()).not.toContain(ROOT);
    fireEvent.change(access(), { target: { value: 'root' } });
    expect(said()).toContain(ROOT);
    await start();
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ request: expect.objectContaining({ action: 'debug-start-root' }) }));
  });

  it.each([
    ['hostPID', 'This Pod shares the node\u2019s processes: root here would be root on the node.'],
    ['hostNetwork', 'This Pod uses the node\u2019s network: root here could capture the node\u2019s traffic.'],
  ])('does not offer root on a Pod with %s, and says why', async (field, why) => {
    const { press, start } = mount(pod({ shares: { [field]: true } }));
    await press();
    expect([...access().querySelectorAll('option')].map((option) => option.disabled)).toEqual([false, true]);
    expect(said()).toContain(why);
    fireEvent.change(access(), { target: { value: 'root' } });
    await start();
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ request: expect.objectContaining({ action: 'debug-start' }) }));
  });

  it.each([
    ['root', 'This Pod or its namespace does not allow root access. Choose Restricted.'],
    ['restricted', 'This namespace\u2019s Pod Security standard does not allow a debug container in this Pod.'],
  ])('advises Restricted only to who chose %s if that was root', async (mode, words) => {
    runAction.mockResolvedValue({ status: 'error', code: 'UNSUPPORTED', message: 'x' } as ActionOutcome);
    const { press, start, result } = mount();
    await press();
    fireEvent.change(access(), { target: { value: mode } });
    await start();
    expect(result.current.operation).toMatchObject({ text: words });
  });
});
