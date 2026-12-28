import type { MenuItem } from '@omniviewdev/kit';
import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cloneElement, type ReactElement } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { accessorOf } from '../connectionSettings.testing';

import { cronJobDefinition } from './cronjobs/definition';
import { deploymentDefinition } from './deployments/definition';
import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import { useRowActions, type ListPage } from './rowActions';
import { stableRows } from './stable';
import { hostRecord } from './testing';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({
  ...(await load<typeof runtime>()),
  extensionRootOf: vi.fn(),
  runAction: vi.fn(),
  callAction: vi.fn(),
}));

const openShell = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const openLogs = vi.fn<PanelHostV1['logs']['open']>();
const panel: PanelHostV1 = { logs: { open: openLogs }, terminal: { open: openShell } };

const running = (name: string, id: string) => ({ name, containerID: id, restartCount: 0, state: { running: {} } });
const pod = (uid: string, sidecar = 'containerd://b') => hostRecord({
  metadata: { name: 'web', namespace: 'shop', uid },
  spec: { containers: [{ name: 'app' }, { name: 'agent' }] },
  status: { phase: 'Running', containerStatuses: [running('app', 'containerd://a'), running('agent', sidecar)] },
}, 'pod:web');
const identified = (record: runtime.HostRecord, uid: string): runtime.HostRecord => ({ ...record, record: { ...record.record, reference: { ...record.record.reference, incarnation: uid } } });

/** A mounted list page of one kind, whose rows are the records `listed` holds now. */
function mount(type: string, listed: { records: runtime.HostRecord[] }) {
  const page: ListPage = {
    plugin: 'kubernetes',
    connection: 'kind-test',
    scope: 'kind',
    panel,
    settings: accessorOf().accessor,
    current: (key) => {
      const record = listed.records.find((candidate) => candidate.key === key);
      return record === undefined ? undefined : { record };
    },
  };
  const hook = renderHook(() => useRowActions(type, page));
  const view = render(<>{hook.result.current.layer}</>);
  // Draws the dialogs again with a new page, as the host does when the list changes.
  return () => { view.rerender(<>{cloneElement(hook.result.current.layer as ReactElement<{ page: ListPage }>, { page: { ...page } })}</>); };
}

const itemsOf = (menu: MenuItem): readonly MenuItem[] => (menu.kind === 'submenu' || menu.kind === 'group' ? menu.items : []);
const labels = (items: readonly MenuItem[]): string[] => items.flatMap((item) => (item.kind === 'separator' ? [] : item.kind === 'radio' ? [] : [String(item.label)]));
const actions = (items: readonly MenuItem[]): MenuItem[] => items.flatMap((item) => (item.kind === 'action' ? [item] : actions(itemsOf(item))));
const press = (items: readonly MenuItem[], label: string): void => {
  const item = actions(items).find((candidate) => candidate.kind === 'action' && candidate.label === label);
  if (item?.kind !== 'action') throw new Error(`no action ${label}`);
  act(() => { item.onSelect(); });
};
const rowMenu = <TRow extends Parameters<NonNullable<typeof podDefinition.list.rowMenu>>[0]>(definition: { model: { rows: (records: readonly runtime.HostRecord[]) => readonly TRow[] }; list: { rowMenu?: (row: TRow) => readonly MenuItem[] } }, record: runtime.HostRecord): readonly MenuItem[] =>
  definition.list.rowMenu!(definition.model.rows([record])[0]!);

beforeEach(() => {
  vi.mocked(runtime.extensionRootOf).mockReturnValue(Object.freeze({}) as runtime.ExtensionRootV1);
  openShell.mockResolvedValue(undefined);
  vi.mocked(runtime.runAction).mockResolvedValue({ status: 'ok', value: runtime.jsonToValue({}) });
  vi.mocked(runtime.callAction).mockResolvedValue(runtime.jsonToValue({}));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the menu of a Pod row', () => {
  it('gives every row action the Pods list declares, so that a button a person adds finds its item', () => {
    const listed = { records: [identified(pod('first'), 'first')] };
    mount(podDefinition.type, listed);
    const given = rowMenu(podDefinition, listed.records[0]!).map((item) => ('label' in item ? [item.id, item.label] : [item.id]));
    expect(podDefinition.list.rowActions?.map(({ id, label }) => [id, label])).toEqual(given);
  });

  it('opens a shell in the chosen container of the clicked Pod, in the instance that runs at the click', () => {
    const listed = { records: [identified(pod('first'), 'first')] };
    mount(podDefinition.type, listed);
    const menu = rowMenu(podDefinition, listed.records[0]!);
    expect(labels(menu)).toEqual(['Logs', 'Shell', 'Debug…']);
    listed.records = [identified(pod('first', 'containerd://restarted'), 'first')];
    press(itemsOf(menu[1]!), 'agent');
    expect(openShell).toHaveBeenCalledOnce();
    expect(openShell.mock.calls[0]![0]).toMatchObject({ record: listed.records[0], params: { container: 'agent', containerID: 'containerd://restarted' }, title: 'web/agent' });
  });

  it('opens the logs of all containers and of one, with the Pod page as their route', () => {
    const listed = { records: [identified(pod('first'), 'first')] };
    mount(podDefinition.type, listed);
    const logs = itemsOf(rowMenu(podDefinition, listed.records[0]!)[0]!);
    press(logs, 'All containers');
    press(logs, 'agent');
    expect(openLogs.mock.calls.map(([target]) => [target.title, target.resource.route])).toEqual([
      ['web', { page: 'pod', connection: 'kind-test', params: { namespace: 'shop', name: 'web' } }],
      ['web/agent', { page: 'pod', connection: 'kind-test', params: { namespace: 'shop', name: 'web' } }],
    ]);
  });

  it.each([['went', []], ['was made again under its name', [identified(pod('second'), 'second')]]])('says a Pod %s and opens nothing', (_how, records) => {
    const listed = { records: [identified(pod('first'), 'first')] };
    mount(podDefinition.type, listed);
    const menu = rowMenu(podDefinition, listed.records[0]!);
    listed.records = records;
    press(itemsOf(menu[1]!), 'app');
    press(itemsOf(menu[0]!), 'All containers');
    expect(openShell).not.toHaveBeenCalled();
    expect(openLogs).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'web left the list' })).toBeTruthy();
  });

  it('says why no shell opens in a Pod no container of which runs, and why one did not open', async () => {
    const listed = { records: [identified(pod('first'), 'first')] };
    mount(podDefinition.type, listed);
    openShell.mockRejectedValue(new Error('refused'));
    press(itemsOf(rowMenu(podDefinition, listed.records[0]!)[1]!), 'app');
    await act(async () => undefined);
    expect(screen.getByText('The host could not open a shell for this Pod and container. A shell needs the right to create pods/exec in namespace shop.')).toBeTruthy();
    const done = identified(hostRecord({ metadata: { name: 'job', namespace: 'shop', uid: 'x' }, spec: { containers: [{ name: 'app' }] }, status: { phase: 'Succeeded' } }, 'pod:job'), 'x');
    expect(rowMenu(podDefinition, done)[1]).toMatchObject({ label: 'Shell', disabled: 'No running container.' });
  });
});

describe('the menus of the other rows', () => {
  const workload = (status: object) => identified(hostRecord({ metadata: { name: 'api', namespace: 'shop', uid: 'd' }, spec: {}, status }, 'deploy:api', deploymentDefinition.type), 'd');

  it('opens the logs of a workload as its page does, and says why when it has no pods', () => {
    const listed = { records: [workload({ replicas: 2 })] };
    mount(deploymentDefinition.type, listed);
    press(rowMenu(deploymentDefinition, listed.records[0]!), 'Logs');
    expect(openLogs.mock.calls[0]![0].resource.route).toEqual({ page: 'deployment', connection: 'kind-test', params: { namespace: 'shop', name: 'api' } });
    expect(rowMenu(deploymentDefinition, workload({}))[0]).toMatchObject({ disabled: 'No Pods' });
  });

  it('opens the logs of a CronJob that has run', () => {
    const cronJob = (status: object) => identified(hostRecord({ metadata: { name: 'nightly', namespace: 'shop', uid: 'c' }, spec: {}, status }, 'cj', cronJobDefinition.type), 'c');
    const listed = { records: [cronJob({ lastScheduleTime: '2026-12-01T00:00:00Z' })] };
    mount(cronJobDefinition.type, listed);
    press(rowMenu(cronJobDefinition, listed.records[0]!), 'Logs');
    expect(openLogs.mock.calls[0]![0]).toMatchObject({ title: 'nightly', resource: { kind: 'CronJob' } });
    expect(rowMenu(cronJobDefinition, cronJob({}))[0]).toMatchObject({ disabled: 'Not run yet' });
  });

  const worker = () => identified(hostRecord({ metadata: { name: 'worker', uid: 'n' }, status: { nodeInfo: { kubeletVersion: 'v1.34.0', operatingSystem: 'linux' } } }, 'node:worker', nodeDefinition.type), 'n');

  // A list that was read again (after an outage) keeps the row of a member that did not change. What acts is of the record that the row is made from now: the old one's collection is gone, and nothing opens on it.
  it('acts on the record of the list that was read again, for a row that was kept through it', () => {
    const before = worker();
    const after = worker();
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((record) => (record === after ? root : undefined));
    const earlier = { rows: nodeDefinition.model.rows([before]), records: [before] };
    const [kept] = stableRows(nodeDefinition.model.rows([after]), [after], earlier);
    expect(kept).toBe(earlier.rows[0]);
    mount(nodeDefinition.type, { records: [after] });

    const menu = nodeDefinition.list.rowMenu!(kept!);

    expect(actions(menu).find((item) => 'label' in item && item.label === 'Node shell…')).not.toHaveProperty('disabled');
    press(menu, 'Node shell…');
    expect(openShell.mock.calls[0]![0].record).toBe(after);
  });

  it('opens the terminal of the clicked Node and leaves the question to the host', async () => {
    const node = worker();
    mount(nodeDefinition.type, { records: [node] });
    press(rowMenu(nodeDefinition, node), 'Node shell…');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(openShell).toHaveBeenCalledOnce();
    const { terminal } = openShell.mock.calls[0]![0].params!;
    expect(openShell.mock.calls[0]![0]).toEqual({ record: node, route: { page: 'node', params: { name: 'worker', terminal } }, params: { terminal } });
    await act(async () => undefined);
    expect(vi.mocked(runtime.runAction).mock.calls.map(([{ request }]) => [request.action, request.reference])).toEqual([['node-shell-start', node.record.reference]]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['answers the host gives without asking', { status: 'denied', code: 'PAUSED', retryAfterSeconds: 21 }, 'No Node shell was started: Omniview did not ask, after your last answers. Try again in 21 seconds.'],
    ['a refusal of the host\'s rules', { status: 'denied', code: 'FORBIDDEN' }, 'No Node shell was started: Omniview does not allow it here.'],
  ] as const)('says in the list why no Node shell was started, after %s', async (_, outcome, words) => {
    vi.mocked(runtime.runAction).mockResolvedValue(outcome);
    const node = worker();
    mount(nodeDefinition.type, { records: [node] });
    press(rowMenu(nodeDefinition, node), 'Node shell…');
    await act(async () => undefined);
    expect(screen.getByRole('dialog', { name: 'Node shell' })).toHaveTextContent(words);
  });

  it('draws no dialog in the list after the person\'s own No to a Node shell', async () => {
    vi.mocked(runtime.runAction).mockResolvedValue({ status: 'denied' });
    const node = worker();
    mount(nodeDefinition.type, { records: [node] });
    press(rowMenu(nodeDefinition, node), 'Node shell…');
    await act(async () => undefined);
    expect(runtime.runAction).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens nothing on a Node that left the list', () => {
    const node = worker();
    const listed = { records: [node] };
    mount(nodeDefinition.type, listed);
    const menu = rowMenu(nodeDefinition, node);
    listed.records = [];
    press(menu, 'Node shell…');
    expect(openShell).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'worker left the list' })).toBeTruthy();
  });
});

describe('the Debug container entry of a Pod\'s row', () => {
  it('opens the form of that Pod, and starts it in a terminal of that record', async () => {
    const record = pod('uid-1');
    mount(podDefinition.type, { records: [record] });
    press(rowMenu(podDefinition, record), 'Debug…');
    expect(screen.getByRole('dialog', { name: 'Debug web' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Image' })).toHaveValue('busybox:1.37.0');
    await act(async () => {
      screen.getByRole('button', { name: 'Start debugging' }).click();
    });
    expect(openShell).toHaveBeenCalledWith(expect.objectContaining({ record, params: expect.objectContaining({ containerID: 'pending' }) }));
  });
});
