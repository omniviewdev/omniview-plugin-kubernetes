import type { MenuItem } from '@omniviewdev/kit';
import type { LogSessionV1, PanelHostV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../../kinds/testing';
import { NO_PANEL } from '../../logs/command';
import { podDetail } from '../data/object';

import { NOT_STARTED } from './availability';
import { podLogsCommand, type PodLogsCommand, type PodLogsInputs } from './command';

// The Logs command of a Pod's header: what it does when it is pressed, and why it cannot be pressed. The panel handle is the host's (`ctx.panel`); here it is a recorder that answers a session. A
// host that predates it leaves `ctx.panel` absent, and the command says so (the contract's rule: a plugin that needs the handle tests for it). The press itself is `../../logs/command`'s; what is the Pod's
// is the reason it has no logs and the target it hands the host.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, openLogSession: vi.fn() };
});

const RUNNING = { metadata: { name: 'cart-api', namespace: 'checkout' }, spec: { containers: [{ name: 'app' }] }, status: { phase: 'Running', containerStatuses: [{ name: 'app', state: { running: { startedAt: '2026-11-19T10:00:00Z' } } }] } };
const PENDING = { metadata: { name: 'queued', namespace: 'checkout' }, spec: { containers: [{ name: 'app' }] }, status: { phase: 'Pending' } };
const PAGE: RouteV1 = { page: 'pod', connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } };

function handle(answer: LogSessionV1 | undefined = { id: 'session-1', close: vi.fn() }) {
  const open = vi.fn<PanelHostV1['logs']['open']>(() => answer);
  const panel: PanelHostV1 = { logs: { open } };
  return { panel, open };
}

function inputs(over: Partial<PodLogsInputs> = {}): PodLogsInputs {
  const record = { ...hostRecord(RUNNING), route: { connection: 'kind-a' } };
  return { plugin: 'kubernetes', panel: handle().panel, record, pod: podDetail(record), namespace: 'checkout', name: 'cart-api', scope: 'kind-a', route: PAGE, ...over };
}

/** A Pod of several containers: two regular ones that ran (one is in a crash loop), one regular one that never started, an init container that finished and a debug container its status does not know. */
const CART = {
  metadata: { name: 'cart-api', namespace: 'checkout' },
  spec: {
    containers: [{ name: 'app' }, { name: 'proxy' }, { name: 'late' }],
    initContainers: [{ name: 'migrate' }],
    ephemeralContainers: [{ name: 'debugger' }],
  },
  status: {
    phase: 'Running',
    containerStatuses: [
      { name: 'app', state: { running: { startedAt: '2026-11-19T10:00:00Z' } } },
      { name: 'proxy', state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, reason: 'Error' } } },
      { name: 'late', state: { waiting: { reason: 'PodInitializing' } } },
    ],
    initContainerStatuses: [{ name: 'migrate', state: { terminated: { reason: 'Completed', exitCode: 0 } } }],
  },
};

/** The inputs of a Pod that is not the default one of `inputs`. */
function podInputs(object: unknown, over: Partial<PodLogsInputs> = {}): PodLogsInputs {
  const record = { ...hostRecord(object), route: { connection: 'kind-a' } };
  return inputs({ record, pod: podDetail(record), ...over });
}

/** The `onSelect` of one entry of the Logs menu, by its id, wherever it is in its groups. */
function entry(command: PodLogsCommand, id: string): () => void {
  const flat = (items: readonly MenuItem[]): MenuItem[] => items.flatMap((item) => (item.kind === 'group' ? flat(item.items) : [item]));
  const found = flat(command.menu ?? []).find((item) => item.id === id);
  if (found?.kind !== 'action') throw new Error(`the Logs menu has no ${id}`);
  return found.onSelect;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('podLogsCommand: pressed', () => {
  it('opens a session in the Logs tool through the panel handle, for the Pod, and has no reason not to', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(inputs({ panel }));
    expect(command.disabledReason).toBeUndefined();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'pod/kind-a/checkout/cart-api', title: 'cart-api', scope: 'kind-a', open: expect.any(Function) }));
  });

  it('asks again each time it is pressed, with the same id: the host knows the Pod from the id, and the same Pod is the same target', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(inputs({ panel }));
    command.onSelect();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]?.[0].id).toBe(open.mock.calls[1]?.[0].id);
  });

  it('does nothing visible when the host cannot open the session (it says why in its console), and does not throw', () => {
    const { panel, open } = handle();
    open.mockReturnValue(undefined);
    expect(() => {
      podLogsCommand(inputs({ panel })).onSelect();
    }).not.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('podLogsCommand: a Pod of several containers', () => {
  it('is the plain press, with no menu, for a Pod whose spec holds one container in all', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(inputs({ panel }));
    expect(command).not.toHaveProperty('menu');
    command.onSelect();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'pod/kind-a/checkout/cart-api', title: 'cart-api' }));
  });

  it('counts the init and debug containers of the spec: a regular container and an init container are two', () => {
    const pair = { ...RUNNING, spec: { containers: [{ name: 'app' }], initContainers: [{ name: 'setup' }] } };
    expect(podLogsCommand(podInputs(pair)).menu).toBeDefined();
  });

  it('offers all containers first, then the containers in the groups the Pod page has, and says each one\'s state', () => {
    const { menu } = podLogsCommand(podInputs(CART));
    expect(menu).toEqual([
      { kind: 'action', id: 'logs:all', label: 'All containers', icon: 'scroll-text', onSelect: expect.any(Function) },
      { kind: 'separator', id: 'logs:separator' },
      {
        kind: 'group',
        id: 'logs:regular',
        label: 'Containers',
        items: [
          { kind: 'action', id: 'logs:regular:app', label: 'app', icon: 'box', visual: { visual: expect.stringMatching(/#container\/app$/) }, metadata: 'Running', onSelect: expect.any(Function) },
          { kind: 'action', id: 'logs:regular:proxy', label: 'proxy', icon: 'box', visual: { visual: expect.stringMatching(/#container\/proxy$/) }, metadata: 'CrashLoopBackOff', onSelect: expect.any(Function) },
          {
            kind: 'action',
            id: 'logs:regular:late',
            label: 'late',
            icon: 'box',
            visual: { visual: expect.stringMatching(/#container\/late$/) },
            metadata: 'PodInitializing',
            disabled: 'This container has not started, so it has no logs yet',
            onSelect: expect.any(Function),
          },
        ],
      },
      {
        kind: 'group',
        id: 'logs:init',
        label: 'Init containers',
        items: [{ kind: 'action', id: 'logs:init:migrate', label: 'migrate', icon: 'box', visual: { visual: expect.stringMatching(/#initContainer\/migrate$/) }, metadata: 'Completed', onSelect: expect.any(Function) }],
      },
      {
        kind: 'group',
        id: 'logs:ephemeral',
        label: 'Debug containers',
        items: [
          {
            kind: 'action',
            id: 'logs:ephemeral:debugger',
            label: 'debugger',
            icon: 'box',
            visual: { visual: expect.stringMatching(/#ephemeralContainer\/debugger$/) },
            disabled: 'This container has not started, so it has no logs yet',
            onSelect: expect.any(Function),
          },
        ],
      },
    ]);
  });

  it('leaves out the group of a kind the Pod has none of', () => {
    const pair = { ...RUNNING, spec: { containers: [{ name: 'app' }, { name: 'proxy' }] }, status: { phase: 'Running', containerStatuses: [{ name: 'app', state: { running: {} } }, { name: 'proxy', state: { running: {} } }] } };
    const { menu } = podLogsCommand(podInputs(pair));
    expect(menu?.map((item) => (item.kind === 'group' ? item.label : item.kind))).toEqual(['action', 'separator', 'Containers']);
  });

  it('keeps a container that ran only before the present run: it has a log to read, and says what it is doing now', () => {
    const [, , regular] = podLogsCommand(podInputs(CART)).menu ?? [];
    const items = regular?.kind === 'group' ? regular.items : [];
    expect(items[1]).toMatchObject({ id: 'logs:regular:proxy', metadata: 'CrashLoopBackOff' });
    expect(items[1]).not.toHaveProperty('disabled');
  });

  it('opens every container from All containers, as the plain press does: the Pod\'s own id and title, and a stream with no container chosen', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(podInputs(CART, { panel }));
    entry(command, 'logs:all')();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(2);
    for (const [target] of open.mock.calls) {
      expect(target).toMatchObject({ id: 'pod/kind-a/checkout/cart-api', title: 'cart-api', scope: 'kind-a' });
    }
    vi.mocked(runtime.openLogSession).mockReturnValue({} as runtime.LogSession);
    open.mock.calls[0]?.[0].open();
    expect(runtime.openLogSession).toHaveBeenCalledWith(expect.objectContaining({ origins: [expect.objectContaining({ resourceId: 'cart-api' })] }));
    expect(vi.mocked(runtime.openLogSession).mock.calls[0]?.[0].selection).toBeUndefined();
  });

  it('opens one container\'s logs in a session of its own: another id, a title that tells it from the others, and a session whose selection pins that container only', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(podInputs(CART, { panel }));
    entry(command, 'logs:regular:proxy')();
    entry(command, 'logs:init:migrate')();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ id: 'pod/kind-a/checkout/cart-api/proxy', title: 'cart-api/proxy', scope: 'kind-a', resource: { label: 'Pod cart-api', kind: 'Pod' } });
    expect(open.mock.calls[1]?.[0]).toMatchObject({ id: 'pod/kind-a/checkout/cart-api/migrate', title: 'cart-api/migrate' });
    vi.mocked(runtime.openLogSession).mockReturnValue({} as runtime.LogSession);
    open.mock.calls[0]?.[0].open();
    open.mock.calls[1]?.[0].open();
    expect(vi.mocked(runtime.openLogSession).mock.calls.map(([request]) => request.selection)).toEqual([
      { rules: [{ where: [{ key: 'container', values: ['proxy'] }] }], include: [], exclude: [] },
      { rules: [{ where: [{ key: 'container', values: ['migrate'] }] }], include: [], exclude: [] },
    ]);
  });

  it('opens a debug container that ran like any other', () => {
    const { panel, open } = handle();
    const ran = { ...CART, status: { ...CART.status, ephemeralContainerStatuses: [{ name: 'debugger', state: { running: {} } }] } };
    const command = podLogsCommand(podInputs(ran, { panel }));
    entry(command, 'logs:ephemeral:debugger')();
    expect(open.mock.calls[0]?.[0]).toMatchObject({ id: 'pod/kind-a/checkout/cart-api/debugger', title: 'cart-api/debugger' });
  });

  it('opens nothing for a container that never ran', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(podInputs(CART, { panel }));
    entry(command, 'logs:regular:late')();
    entry(command, 'logs:ephemeral:debugger')();
    expect(open).not.toHaveBeenCalled();
  });

  it('has no menu while the whole command cannot be pressed: no panel handle, or no container of the Pod has started', () => {
    const bare = podLogsCommand(podInputs(CART, { panel: undefined }));
    expect(bare.disabledReason).toBe(NO_PANEL);
    expect(bare).not.toHaveProperty('menu');
    const pending = { ...CART, status: { phase: 'Pending' } };
    const waiting = podLogsCommand(podInputs(pending));
    expect(waiting.disabledReason).toBe(NOT_STARTED);
    expect(waiting).not.toHaveProperty('menu');
  });
});

describe('podLogsCommand: the reasons it cannot be pressed', () => {
  it('says that this host cannot show logs when it gave the page no panel handle, and opens nothing', () => {
    const command = podLogsCommand(inputs({ panel: undefined }));
    expect(command.disabledReason).toBe(NO_PANEL);
    expect(NO_PANEL).toBe('This version of Omniview cannot show logs here.');
    expect(() => {
      command.onSelect();
    }).not.toThrow();
  });

  it('says that no container has started for a Pod that has none, and never asks the host for a session that can only fail', () => {
    const { panel, open } = handle();
    const record = { ...hostRecord(PENDING), route: { connection: 'kind-a' } };
    const command = podLogsCommand(inputs({ panel, record, pod: podDetail(record), name: 'queued' }));
    expect(command.disabledReason).toBe(NOT_STARTED);
    command.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('gives the host\'s reason first when both hold: a host that cannot show logs cannot show them when the Pod starts either', () => {
    const record = { ...hostRecord(PENDING), route: { connection: 'kind-a' } };
    expect(podLogsCommand(inputs({ panel: undefined, record, pod: podDetail(record), name: 'queued' })).disabledReason).toBe(NO_PANEL);
  });
});

// The Containers tab has a Logs button in the header of each container: the command of the page, asked for one container. It does what the menu's row of that container does, and when it cannot, it says what the row says.
describe('podLogsCommand: the Logs button of one container', () => {
  it('opens the session of that container only, as its row in the menu does, and does it for a Pod of one container too, which has no menu', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(podInputs(CART, { panel }));
    const action = command.container('proxy');
    expect(action.disabledReason).toBeUndefined();
    action.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ id: 'pod/kind-a/checkout/cart-api/proxy', title: 'cart-api/proxy', scope: 'kind-a', resource: { label: 'Pod cart-api', kind: 'Pod' } });
    vi.mocked(runtime.openLogSession).mockReturnValue({} as runtime.LogSession);
    open.mock.calls[0]?.[0].open();
    expect(vi.mocked(runtime.openLogSession).mock.calls[0]?.[0].selection).toEqual({ rules: [{ where: [{ key: 'container', values: ['proxy'] }] }], include: [], exclude: [] });

    const one = handle();
    const single = podLogsCommand(inputs({ panel: one.panel }));
    expect(single).not.toHaveProperty('menu');
    single.container('app').onSelect();
    expect(one.open).toHaveBeenCalledWith(expect.objectContaining({ id: 'pod/kind-a/checkout/cart-api/app', title: 'cart-api/app' }));
  });

  it('opens an init container and a debug container that ran, in the session of their own, as a regular container', () => {
    const { panel, open } = handle();
    const ran = { ...CART, status: { ...CART.status, ephemeralContainerStatuses: [{ name: 'debugger', state: { running: {} } }] } };
    const command = podLogsCommand(podInputs(ran, { panel }));
    command.container('migrate').onSelect();
    command.container('debugger').onSelect();
    expect(open.mock.calls.map(([target]) => target.id)).toEqual(['pod/kind-a/checkout/cart-api/migrate', 'pod/kind-a/checkout/cart-api/debugger']);
  });

  it('says that the container has not started, in the words of the menu\'s row, when it never ran, and opens nothing', () => {
    const { panel, open } = handle();
    const command = podLogsCommand(podInputs(CART, { panel }));
    for (const name of ['late', 'debugger']) {
      const action = command.container(name);
      expect(action.disabledReason).toBe('This container has not started, so it has no logs yet');
      action.onSelect();
    }

    expect(open).not.toHaveBeenCalled();
  });

  it('keeps a container that ran only before the present run enabled: it has a log to read', () => {
    expect(podLogsCommand(podInputs(CART)).container('proxy').disabledReason).toBeUndefined();
  });

  it('says that this host cannot show logs when it gave the page no panel handle, for each container: the host\'s reason comes first', () => {
    const command = podLogsCommand(podInputs(CART, { panel: undefined }));
    for (const name of ['app', 'late']) {
      const action = command.container(name);
      expect(action.disabledReason).toBe(NO_PANEL);
      expect(() => {
        action.onSelect();
      }).not.toThrow();
    }
  });

  it('says that the container has not started, and not that no container has, for a Pod none of whose containers started', () => {
    const { panel, open } = handle();
    const pending = { ...CART, status: { phase: 'Pending' } };
    const command = podLogsCommand(podInputs(pending, { panel }));
    const action = command.container('app');
    expect(command.disabledReason).toBe(NOT_STARTED);
    expect(action.disabledReason).toBe('This container has not started, so it has no logs yet');
    action.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('says that a container the Pod does not list has not started, and opens nothing', () => {
    const { panel, open } = handle();
    const action = podLogsCommand(podInputs(CART, { panel })).container('nowhere');
    expect(action.disabledReason).toBe('This container has not started, so it has no logs yet');
    action.onSelect();
    expect(open).not.toHaveBeenCalled();
  });
});
