import type { MenuItem } from '@omniviewdev/kit';
import { podActions, terminalActions } from '@omniviewdev/kubernetes-extension-points';
import type { PanelHostV1, TerminalMenuOriginV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { locateObject } from '../../extensions/object';
import { useKindObject } from '../../kinds/detail/useKindObject';
import { hostRecord } from '../../kinds/testing';

import { usePodShell, type PodShellCommand } from './command';
import { usePodTerminalMenu } from './menu';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({
  ...(await load<typeof runtime>()),
  extensionRootOf: vi.fn(),
  useConnectionMetadata: vi.fn(),
}));
vi.mock('../../kinds/detail/useKindObject', () => ({ useKindObject: vi.fn() }));

const type = 'k8s:/pods';
const locator = { namespace: 'shop', name: 'api' };
const app = { container: 'app', containerID: 'containerd://instance-a', containerRestart: '0' };
const agent = { container: 'agent', containerID: 'containerd://instance-b', containerRestart: '2' };
const observed = new Set<runtime.HostRecord>();
const root = Object.freeze({}) as runtime.ExtensionRootV1;
const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const terminal = { open };
/** A container of the Pod as the test builds it: where it runs, and, when the test says, the state its status reports in place of the default. */
type Instance = typeof app & { readonly state?: Record<string, unknown> };
const base: {
  phase: string;
  connection: string;
  uid: string;
  manager: string;
  containers: Instance[];
} = {
  phase: 'Running',
  connection: 'west',
  uid: 'first',
  manager: 'operator',
  containers: [app],
};
function pod(
  over: Partial<typeof base> & {
    deleting?: boolean;
    waiting?: boolean;
    omitID?: boolean;
    omitRestart?: boolean;
    nonRegular?: boolean;
    labels?: Record<string, string>;
    /** Names of init and debug containers: the spec lists them and their statuses say how they went. */
    init?: string[];
    debug?: string[];
    /** The statuses come in the reverse of the spec's order. */
    reversed?: boolean;
  } = {},
) {
  const {
    phase,
    connection,
    uid,
    manager,
    containers,
    deleting,
    waiting,
    omitID,
    omitRestart,
    nonRegular,
  } = { ...base, ...over };
  const { init, debug, reversed } = over;
  const statuses = containers.map(({ container: name, containerID, containerRestart, state }) => ({
    name,
    ...(!omitID && { containerID }),
    ...(!omitRestart && { restartCount: Number(containerRestart) }),
    state: state ?? (waiting ? { waiting: {} } : { running: {} }),
  }));
  const record = hostRecord({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      ...locator,
      uid,
      labels:
        over.labels ??
        (manager ? { 'extensions.omniview.dev/managed-by': manager, private: 'not disclosed' } : {}),
      ...(deleting ? { deletionTimestamp: '2026-01-01T00:00:00Z' } : {}),
    },
    spec: {
      containers: nonRegular
        ? []
        : containers.map(({ container: name }) => ({ name, image: 'example/image' })),
      ...(init ? { initContainers: init.map((name) => ({ name })) } : {}),
      ...(debug ? { ephemeralContainers: debug.map((name) => ({ name })) } : {}),
    },
    status: {
      phase,
      containerStatuses: reversed ? statuses.toReversed() : statuses,
      ...(init
        ? { initContainerStatuses: init.map((name) => ({ name, state: { terminated: { reason: 'Completed', exitCode: 0 } } })) }
        : {}),
      ...(debug
        ? { ephemeralContainerStatuses: debug.map((name) => ({ name, state: { running: {} } })) }
        : {}),
    },
  });
  record.route.connection = connection;
  record.record.reference.incarnation = uid;
  return record;
}
function locate(record: runtime.HostRecord) {
  return locateObject(
    record,
    record.route.connection,
    locator.namespace,
    locator.name,
    type,
    'Pod',
  );
}
function origin(connection = 'west', uid = 'first', target = app): TerminalMenuOriginV1 {
  return {
    surface: 'terminal-body',
    route: { page: 'pod', params: { ...locator, ...target } },
    connection,
    extensionScopeKey: uid,
  };
}
function source(record: runtime.HostRecord | undefined, retained?: runtime.HostRecord) {
  return {
    state: { kind: 'loaded' as const },
    deleted: false,
    live: true,
    refreshing: false,
    failure: undefined,
    record: record ?? retained,
    currentRecord: record,
    connect: vi.fn(),
    refresh: vi.fn(),
    retry: vi.fn(),
  };
}
beforeEach(() => {
  open.mockReset().mockResolvedValue(undefined);
  // What the connection serves is not known here: the Pod facts have no `clusterCapabilities`.
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
    supported: false,
    transportAvailable: false,
    isLoading: false,
    error: undefined,
    snapshot: undefined,
    refresh: vi.fn(),
  } as never);
  vi.mocked(runtime.extensionRootOf).mockImplementation((record) =>
    observed.has(record) ? root : undefined,
  );
});
afterEach(() => {
  cleanup();
  observed.clear();
  vi.clearAllMocks();
});

describe('Kubernetes session menu: the hit native shell, not the foreground page', () => {
  it('keeps same-named Pods separate and discloses only the current owner projection', () => {
    const west = pod(),
      east = pod({ connection: 'east', uid: 'second', manager: '' });
    observed.add(west);
    observed.add(east);
    const eastRoot = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((original) =>
      original === west ? root : original === east ? eastRoot : undefined,
    );
    vi.mocked(useKindObject).mockImplementation((_kind, { connectionID }) =>
      source(connectionID === 'east' ? east : west),
    );
    const { result, rerender } = renderHook(usePodTerminalMenu, { initialProps: origin() });
    expect(result.current).toEqual({
      extensionScopeKey: 'first',
      extensionRoot: root,
      outlet: { point: terminalActions.id, context: { kind: 'Pod', managedBy: 'operator' } },
    });
    expect(result.current?.extensionRoot).toBe(root);
    rerender(origin('east', 'second'));
    expect(result.current).toEqual({
      extensionScopeKey: 'second',
      extensionRoot: eastRoot,
      outlet: { point: terminalActions.id, context: { kind: 'Pod' } },
    });
    expect(result.current?.extensionRoot).toBe(eastRoot);
    rerender(origin('west', 'second'));
    expect(result.current).toBeUndefined();
    rerender(origin('west', 'first', agent));
    expect(result.current).toBeUndefined();
  });

  it('publishes no manager for a Pod whose manager label is empty, as for one with no such label: an empty value is no value, on the screen\'s point and on the tab\'s', () => {
    const empty = pod({ labels: { 'extensions.omniview.dev/managed-by': '', private: 'not disclosed' } });
    const none = pod({ manager: '' });
    for (const current of [empty, none]) {
      observed.add(current);
      vi.mocked(useKindObject).mockReturnValue(source(current));
      const screen = renderHook(usePodTerminalMenu, { initialProps: origin() });
      expect(screen.result.current?.outlet).toEqual({ point: terminalActions.id, context: { kind: 'Pod' } });
      const tab = renderHook(usePodTerminalMenu, { initialProps: { ...origin(), surface: 'session-tab' as const } });
      expect(tab.result.current?.outlet.context).not.toHaveProperty('managedBy');
      expect(tab.result.current?.outlet.context).toHaveProperty('labelKeys');
    }
  });

  it('gives the tab of the session the menu of the Pod, with the facts of its Pod, and the screen the terminal\'s own: one verification, two points', () => {
    const current = pod();
    observed.add(current);
    vi.mocked(useKindObject).mockReturnValue(source(current));
    const tab = { ...origin(), surface: 'session-tab' as const };
    const { result, rerender } = renderHook(usePodTerminalMenu, { initialProps: tab });
    expect(result.current).toEqual({
      extensionScopeKey: 'first',
      extensionRoot: root,
      outlet: {
        point: podActions.id,
        context: {
          name: 'api',
          namespace: 'shop',
          uid: 'first',
          phase: 'Running',
          status: 'Running',
          containers: ['app'],
          restarts: 0,
          labelKeys: ['extensions.omniview.dev/managed-by', 'private'],
          managedBy: 'operator',
        },
      },
    });
    expect(JSON.stringify(result.current)).not.toContain('not disclosed');
    rerender(origin());
    expect(result.current?.outlet.point).toBe(terminalActions.id);
    // The tab has no menu for a Pod that is not the session's own live container either.
    for (const other of [pod({ uid: 'new' }), pod({ containers: [{ ...app, containerRestart: '1' }] })]) {
      observed.add(other);
      vi.mocked(useKindObject).mockReturnValue(source(other));
      rerender(tab);
      expect(result.current).toBeUndefined();
    }
  });

  it('tells the contributors of the session tab what the connection serves once that is known, and the screen\'s own menu reads nothing of the connection', () => {
    const current = pod();
    observed.add(current);
    vi.mocked(useKindObject).mockReturnValue(source(current));
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      error: undefined,
      snapshot: {
        active: true,
        refreshing: false,
        entries: { 'kubernetes.capabilities': { state: 'current', value: 'argo,metrics', observedAt: '' } },
      },
      refresh: vi.fn(),
    } as never);
    const { result, rerender } = renderHook(usePodTerminalMenu, {
      initialProps: { ...origin(), surface: 'session-tab' as const },
    });
    expect(result.current?.outlet.context).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
    expect(runtime.useConnectionMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ connectionID: 'west', enabled: true }),
    );
    // The screen's menu has its own facts (`kind`, `managedBy`) and none of them is the connection's: it reads none of the connection's.
    rerender(origin());
    expect(result.current?.outlet.context).toEqual({ kind: 'Pod', managedBy: 'operator' });
    expect(runtime.useConnectionMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('does not start a Pod read for another page, an absent selector, or an ambiguous envelope', () => {
    vi.mocked(useKindObject).mockReturnValue(source(undefined));
    const valid = origin();
    const { result, rerender } = renderHook(usePodTerminalMenu, { initialProps: valid });
    for (const invalid of [
      { ...valid, surface: 'terminal-menu' as unknown as 'session-tab' },
      { ...valid, connection: '' },
      { ...valid, extensionScopeKey: '' },
      { ...valid, route: { page: 'deployment', params: valid.route.params } },
      ...[
        { ...locator },
        { ...locator, ...app, connection: 'east' },
        { ...locator, ...app, containerRestart: '-1' },
        { ...locator, ...app, containerRestart: '00' },
        { ...locator, ...app, containerID: '' },
      ].map((params) => ({ ...valid, route: { page: 'pod', params } })),
    ]) {
      rerender(invalid);
      expect(result.current).toBeUndefined();
      expect(vi.mocked(useKindObject).mock.lastCall?.[1].connectionID).toBeUndefined();
    }
  });

  it('drops the item after denial, source retirement, UID replacement, container restart, or a nonrunning Pod', () => {
    const valid = origin();
    const current = pod();
    observed.add(current);
    vi.mocked(useKindObject).mockReturnValue(source(current));
    const { result, rerender } = renderHook(usePodTerminalMenu, { initialProps: valid });
    expect(result.current?.extensionScopeKey).toBe('first');
    observed.delete(current);
    rerender(valid);
    expect(result.current).toBeUndefined();
    observed.add(current);
    vi.mocked(useKindObject).mockReturnValue(source(undefined, current));
    rerender(valid);
    expect(result.current).toBeUndefined();
    for (const other of [
      pod({ uid: 'new' }),
      pod({ connection: 'east' }),
      pod({ phase: 'Pending' }),
      pod({ deleting: true }),
      pod({ waiting: true }),
      pod({ nonRegular: true }),
      pod({ omitID: true }),
      pod({ omitRestart: true }),
      pod({ containers: [{ ...app, containerID: 'containerd://new' }] }),
      pod({ containers: [{ ...app, containerRestart: '1' }] }),
    ]) {
      observed.add(other);
      vi.mocked(useKindObject).mockReturnValue(source(other));
      rerender(valid);
      expect(result.current).toBeUndefined();
    }
    expect(open).not.toHaveBeenCalled();
  });
});

/** The containers the Shell button offers: the actions of its group, in order. */
function offered(shell: PodShellCommand): MenuItem[] {
  return (shell.button.menu ?? []).flatMap((item) => (item.kind === 'group' ? [...item.items] : []));
}

/** The `onSelect` of the container of that name in the Shell menu. */
function chooser(shell: PodShellCommand, label: string): () => void {
  const item = offered(shell).find((candidate) => candidate.kind === 'action' && candidate.label === label);
  if (item?.kind !== 'action') throw new Error(`the Shell menu has no ${label}`);
  return item.onSelect;
}

describe('native Pod shell launch', () => {
  it('launches only on a user command, with the original record and the selected live container incarnation', () => {
    const record = pod();
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current.button.disabledReason).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    act(() => result.current.button.onSelect());
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0].record).toBe(record);
    expect(open).toHaveBeenCalledWith({
      record,
      route: { page: 'pod', params: { ...locator, ...app } },
      params: app,
      title: 'api/app',
    });
  });

  it('opens the one regular container from the button, with no menu, whatever init and debug containers the Pod has', () => {
    const record = pod({ init: ['setup'], debug: ['debugger'] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current.button.disabledReason).toBeUndefined();
    expect(result.current.button).not.toHaveProperty('menu');
    act(() => result.current.button.onSelect());
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({
      record,
      route: { page: 'pod', params: { ...locator, ...app } },
      params: app,
      title: 'api/app',
    });
  });

  it('asks for a tab named <pod>/<container>, the form a log session of one container has, for the container the shell opens in: a Pod of one container too', () => {
    const record = pod();
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    act(() => result.current.button.onSelect());
    expect(open.mock.calls.map(([request]) => request.title)).toEqual(['api/app']);
  });

  it('names each container of a Pod of several as its own tab, so the shells of one Pod are not twins: the container the menu chooses is the one named', () => {
    const record = pod({ containers: [app, agent] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    act(chooser(result.current, 'agent'));
    act(chooser(result.current, 'app'));
    expect(open.mock.calls.map(([request]) => [request.params?.container, request.title])).toEqual([
      ['agent', 'api/agent'],
      ['app', 'api/app'],
    ]);
  });

  it('keeps the name out of what the session\'s menu is verified against: the route handed to the host is accepted, field for field, by the Pod menu of both surfaces', () => {
    const record = pod({ containers: [app, agent] });
    observed.add(record);
    vi.mocked(useKindObject).mockReturnValue(source(record));
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    act(chooser(result.current, 'agent'));
    const [request] = open.mock.calls[0];
    expect(request.title).toBe('api/agent');
    expect(Object.keys(request.route.params).sort()).toEqual(['container', 'containerID', 'containerRestart', 'name', 'namespace']);
    expect(request.params).toEqual(agent);
    for (const surface of ['session-tab', 'terminal-body'] as const) {
      const menu = renderHook(usePodTerminalMenu, { initialProps: { surface, route: request.route, connection: 'west', extensionScopeKey: 'first' } });
      expect(menu.result.current?.extensionScopeKey, surface).toBe('first');
    }
  });

  it('offers the regular containers from the button of a Pod with several, in the spec\'s order, and none from the overflow menu', () => {
    const record = pod({ containers: [app, agent], reversed: true });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current).not.toHaveProperty('entries');
    expect(result.current.button.disabledReason).toBeUndefined();
    expect(result.current.button.menu).toEqual([
      {
        kind: 'group',
        id: 'shell:containers',
        label: 'Containers',
        items: [
          { kind: 'action', id: 'shell:app', label: 'app', icon: 'box', visual: { visual: `res:${record.addressKey}#container/app` }, metadata: 'Running', onSelect: expect.any(Function) },
          { kind: 'action', id: 'shell:agent', label: 'agent', icon: 'box', visual: { visual: `res:${record.addressKey}#container/agent` }, metadata: 'Running', onSelect: expect.any(Function) },
        ],
      },
    ]);
    // A host that predates the menu draws the button plain and presses it: that chooses no container.
    act(() => result.current.button.onSelect());
    expect(open).not.toHaveBeenCalled();
    act(chooser(result.current, 'agent'));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({
      record,
      route: { page: 'pod', params: { ...locator, ...agent } },
      params: agent,
      title: 'api/agent',
    });
  });

  it.each([
    ['waiting', { waiting: { reason: 'ImagePullBackOff' } }, 'ImagePullBackOff', 'A shell needs a running container; this one is waiting (ImagePullBackOff)'],
    ['waiting with no reason', { waiting: {} }, 'Waiting', 'A shell needs a running container; this one is waiting'],
    ['terminated', { terminated: { reason: 'Completed', exitCode: 0 } }, 'Completed', 'A shell needs a running container; this one has terminated (Completed)'],
    ['terminated with no reason', { terminated: { exitCode: 2 } }, 'Terminated', 'A shell needs a running container; this one has terminated'],
    ['not reported by its status', {}, undefined, 'A shell needs a running container; this one has not started'],
  ])('lists a container that is %s, disabled with its reason, beside the one that runs', (_, state, word, reason) => {
    const record = pod({ containers: [app, { ...agent, state }] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current.button.disabledReason).toBeUndefined();
    expect(offered(result.current)).toEqual([
      expect.objectContaining({ id: 'shell:app', metadata: 'Running' }),
      {
        kind: 'action',
        id: 'shell:agent',
        label: 'agent',
        icon: 'box',
        visual: { visual: `res:${record.addressKey}#container/agent` },
        ...(word === undefined ? {} : { metadata: word }),
        disabled: reason,
        onSelect: expect.any(Function),
      },
    ]);
    // The Menu joins a reason and a state text with "; ", so a reason that ends with a full stop would read ".; Waiting".
    expect(reason.endsWith('.')).toBe(false);
    // The one container that runs is not the choice of a plain press either: the menu is where a container is chosen.
    act(() => result.current.button.onSelect());
    act(chooser(result.current, 'agent'));
    expect(open).not.toHaveBeenCalled();
  });

  it('lists a running container whose instance is not verified as disabled too, and says it runs', () => {
    const record = pod({ containers: [app, { ...agent, containerID: '' }] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(offered(result.current)[1]).toMatchObject({
      id: 'shell:agent',
      metadata: 'Running',
      disabled: 'A shell needs a verified running container; this one is not verified yet',
    });
    act(chooser(result.current, 'agent'));
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps the button disabled, with no menu, when no container is running: a menu of rows that cannot be chosen is no help', () => {
    const record = pod({ containers: [app, agent], waiting: true });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current.button.disabledReason).toBe('This Pod has no verified running container.');
    expect(result.current.button).not.toHaveProperty('menu');
    act(() => result.current.button.onSelect());
    expect(open).not.toHaveBeenCalled();
  });

  it('lists the regular containers: init containers are refused, and a debug container with no verified instance is none', () => {
    const record = pod({ containers: [app, agent], init: ['setup'], debug: ['debugger'] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(offered(result.current).map((item) => item.id)).toEqual(['shell:app', 'shell:agent']);
  });

  it('keeps the same menu while nothing it draws changes, and draws another when a container changes state', () => {
    const record = pod({ containers: [app, agent] });
    const relabelled = pod({ containers: [app, agent], manager: 'someone-else' });
    const crashing = pod({ containers: [app, { ...agent, state: { waiting: { reason: 'CrashLoopBackOff' } } }] });
    for (const each of [record, relabelled, crashing]) observed.add(each);
    // Versions of one Pod: the host gives them one address, so the visual each container names is the same.
    relabelled.addressKey = crashing.addressKey = record.addressKey;
    const { result, rerender } = renderHook(
      ({ current }: { current: runtime.HostRecord }) => usePodShell(terminal, locate(current)),
      { initialProps: { current: record } },
    );
    const first = result.current.button.menu;
    rerender({ current: record });
    expect(result.current.button.menu).toBe(first);
    // What the kit compares to dismiss an open menu is what it draws: a label of the Pod is none of it.
    rerender({ current: relabelled });
    expect(JSON.stringify(result.current.button.menu)).toBe(JSON.stringify(first));
    rerender({ current: crashing });
    expect(JSON.stringify(result.current.button.menu)).not.toBe(JSON.stringify(first));
    expect(offered(result.current)[1]).toMatchObject({ metadata: 'CrashLoopBackOff' });
  });

  it('never opens from a clone, retired witness, obsolete callback, unmounted page, or an older host', () => {
    const west = pod(),
      east = pod({ connection: 'east' });
    observed.add(west);
    observed.add(east);
    const { result, rerender, unmount } = renderHook(
      ({ record, host }: { record: runtime.HostRecord; host: PanelHostV1['terminal'] }) =>
        usePodShell(host, locate(record)),
      { initialProps: { record: west, host: terminal } },
    );
    const stale = result.current.button.onSelect;
    observed.delete(west);
    act(stale);
    const renewed = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((record) =>
      observed.has(record) ? renewed : undefined,
    );
    observed.add(west);
    act(stale);
    rerender({ record: east, host: terminal });
    act(stale);
    for (const props of [
      { record: structuredClone(west), host: terminal },
      { record: west, host: undefined },
    ]) {
      rerender(props);
      expect(result.current.button.disabledReason).toBeTruthy();
      act(result.current.button.onSelect);
    }
    rerender({ record: west, host: terminal });
    act(stale);
    const closed = result.current.button.onSelect;
    unmount();
    act(closed);
    expect(open).not.toHaveBeenCalled();
  });

  it('never opens a container from an obsolete menu: a retired or renewed witness, another Pod, or an unmounted page', () => {
    const west = pod({ containers: [app, agent] }),
      east = pod({ containers: [app, agent], connection: 'east' });
    observed.add(west);
    observed.add(east);
    const { result, rerender, unmount } = renderHook(
      ({ record }: { record: runtime.HostRecord }) => usePodShell(terminal, locate(record)),
      { initialProps: { record: west } },
    );
    const stale = chooser(result.current, 'agent');
    observed.delete(west);
    act(stale);
    const renewed = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((record) =>
      observed.has(record) ? renewed : undefined,
    );
    observed.add(west);
    act(stale);
    rerender({ record: east });
    act(stale);
    expect(open).not.toHaveBeenCalled();
    // The menu of the render that is current still opens, for the Pod that is current.
    act(chooser(result.current, 'agent'));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0].record).toBe(east);
    const closed = chooser(result.current, 'agent');
    unmount();
    act(closed);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens through the host handle of the render that drew the menu: a menu that outlives its handle would call a host that is gone', () => {
    const record = pod({ containers: [app, agent] });
    observed.add(record);
    const renewed = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ host }: { host: PanelHostV1['terminal'] }) => usePodShell(host, locate(record)),
      { initialProps: { host: terminal } },
    );
    rerender({ host: { open: renewed } });
    act(chooser(result.current, 'agent'));
    expect(renewed).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('reports a sanitized refusal only at the matching page and never substitutes an unverified launch', async () => {
    const record = pod();
    observed.add(record);
    open.mockRejectedValueOnce(new Error('sensitive backend detail'));
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    await act(async () => {
      result.current.button.onSelect();
    });
    expect(result.current.operation).toMatchObject({
      state: 'failed',
      text: 'The host could not open a shell for this Pod and container.',
    });
    expect(open).toHaveBeenCalledTimes(1);
    act(() => result.current.operation?.onDismiss?.());
    expect(result.current.operation).toBeUndefined();
  });

  it('reports a sanitized refusal for a container chosen from the menu, and keeps the menu', async () => {
    const record = pod({ containers: [app, agent] });
    observed.add(record);
    open.mockRejectedValueOnce(new Error('sensitive backend detail'));
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    await act(async () => {
      chooser(result.current, 'agent')();
    });
    expect(result.current.operation).toMatchObject({
      state: 'failed',
      text: 'The host could not open a shell for this Pod and container.',
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(offered(result.current)).toHaveLength(2);
  });
});

// The Containers tab has a Shell button in the header of each regular container: the page's command, asked for one container. It is the row of that container in the Shell menu: the same launch, the same fences, and the same reasons.
describe('native Pod shell launch: the Shell button of one container', () => {
  it('launches the shell of that container, as its row in the menu does, with the original record, the container\'s live incarnation and a tab named for it', () => {
    const record = pod({ containers: [app, agent] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    const action = result.current.container('agent');
    expect(action?.disabledReason).toBeUndefined();
    act(() => action?.onSelect());
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0].record).toBe(record);
    expect(open).toHaveBeenCalledWith({ record, route: { page: 'pod', params: { ...locator, ...agent } }, params: agent, title: 'api/agent' });
  });

  it('launches the one container of a Pod that has one, which has no menu', () => {
    const record = pod();
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current.button).not.toHaveProperty('menu');
    act(() => result.current.container('app')?.onSelect());
    expect(open).toHaveBeenCalledWith({ record, route: { page: 'pod', params: { ...locator, ...app } }, params: app, title: 'api/app' });
  });

  it('is none for an init container and for a debug container, which the exec backend refuses, and for a container the Pod does not have', () => {
    const record = pod({ containers: [app, agent], init: ['setup'], debug: ['debugger'] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(result.current.container('setup')).toBeUndefined();
    expect(result.current.container('debugger')).toBeUndefined();
    expect(result.current.container('nowhere')).toBeUndefined();
    expect(result.current.container('app')).toBeDefined();
  });

  it.each([
    ['waiting', { waiting: { reason: 'ImagePullBackOff' } }, 'A shell needs a running container; this one is waiting (ImagePullBackOff)'],
    ['terminated', { terminated: { reason: 'Completed', exitCode: 0 } }, 'A shell needs a running container; this one has terminated (Completed)'],
    ['not reported by its status', {}, 'A shell needs a running container; this one has not started'],
  ])('says why a container that is %s has no shell, in the words of its row in the menu, and opens nothing', (_, state, reason) => {
    const record = pod({ containers: [app, { ...agent, state }] });
    observed.add(record);
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    const action = result.current.container('agent');
    expect(action?.disabledReason).toBe(reason);
    act(() => action?.onSelect());
    expect(open).not.toHaveBeenCalled();
    expect(result.current.container('app')?.disabledReason).toBeUndefined();
  });

  it('says the reason of the whole command when it cannot be pressed, for every container: no terminal handle on the host, or no verified, current Pod', () => {
    const record = pod({ containers: [app, agent] });
    const { result: bare } = renderHook(() => usePodShell(undefined, locate(record)));
    expect(bare.current.container('app')?.disabledReason).toBe('This version of Omniview cannot open a Pod shell.');
    // The Pod was never observed: nothing opens from a record the host did not attest.
    const { result: unverified } = renderHook(() => usePodShell(terminal, locate(record)));
    expect(unverified.current.container('agent')?.disabledReason).toBe('Shell needs a verified, current Pod in this connection.');
    act(() => unverified.current.container('agent')?.onSelect());
    expect(open).not.toHaveBeenCalled();
  });

  it('never opens from an action that is obsolete: a retired witness, another Pod, or an unmounted page', () => {
    const west = pod({ containers: [app, agent] }),
      east = pod({ containers: [app, agent], connection: 'east' });
    observed.add(west);
    observed.add(east);
    const { result, rerender, unmount } = renderHook(
      ({ record }: { record: runtime.HostRecord }) => usePodShell(terminal, locate(record)),
      { initialProps: { record: west } },
    );
    const stale = result.current.container('agent');
    observed.delete(west);
    act(() => stale?.onSelect());
    observed.add(west);
    rerender({ record: east });
    act(() => stale?.onSelect());
    expect(open).not.toHaveBeenCalled();
    // The action of the render that is current still opens, for the Pod that is current.
    act(() => result.current.container('agent')?.onSelect());
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0].record).toBe(east);
    const closed = result.current.container('agent');
    unmount();
    act(() => closed?.onSelect());
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('reports a sanitized refusal for the container it was pressed for, in the header\'s slot, as the menu does', async () => {
    const record = pod({ containers: [app, agent] });
    observed.add(record);
    open.mockRejectedValueOnce(new Error('sensitive backend detail'));
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    await act(async () => {
      result.current.container('agent')?.onSelect();
    });
    expect(result.current.operation).toMatchObject({ state: 'failed', text: 'The host could not open a shell for this Pod and container.' });
  });
});

describe('a shell in a debug container', () => {
  const debugged = () => {
    const record = pod({ debug: ['debugger-1'] });
    const { status } = record.record.body as unknown as { status: { ephemeralContainerStatuses: Array<Record<string, unknown>> } };
    Object.assign(status.ephemeralContainerStatuses[0] ?? {}, { containerID: 'containerd://debug', restartCount: 0 });
    observed.add(record);
    return record;
  };

  it('is offered in the Shell menu, in a group of its own, beside the one regular container', () => {
    const record = debugged();
    const { result } = renderHook(() => usePodShell(terminal, locate(record)));
    const menu = result.current.button.menu ?? [];
    expect(menu.map((item) => item.kind === 'group' && [item.label, item.items.map((entry) => entry.kind === 'action' && entry.label)])).toEqual([['Containers', ['app']], ['Debug containers', ['debugger-1']]]);
    const group = menu[1];
    const entry = group?.kind === 'group' ? group.items[0] : undefined;
    act(() => {
      if (entry?.kind === 'action') entry.onSelect?.();
    });
    const target = { container: 'debugger-1', containerID: 'containerd://debug', containerRestart: '0' };
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ params: target, title: 'api/debugger-1' }));
    expect(result.current.container('debugger-1')?.disabledReason).toBeUndefined();
  });

  it('keeps its tab\'s menu, for the session opened before the container ran and for one opened after', () => {
    const record = debugged();
    vi.mocked(useKindObject).mockReturnValue(source(record));
    for (const target of [{ container: 'debugger-1', containerID: 'pending', containerRestart: '0' }, { container: 'debugger-1', containerID: 'containerd://debug', containerRestart: '0' }]) {
      const { result } = renderHook(usePodTerminalMenu, { initialProps: origin('west', 'first', target) });
      expect(result.current?.extensionScopeKey).toBe('first');
    }

    const { result } = renderHook(usePodTerminalMenu, { initialProps: origin('west', 'first', { ...app, containerID: 'pending' }) });
    expect(result.current).toBeUndefined();
  });
});
