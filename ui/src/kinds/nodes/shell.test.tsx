import { Button } from '@omniviewdev/kit';
import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { fireEvent, render, screen } from '@testing-library/react';
import { Activity } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { accessorOf, held } from '../../connectionSettings.testing';
import { settle } from '../../landing/organization/testing';
import type { KindSessionInput } from '../definition';
import { hostRecord } from '../testing';

import { useNodeShell } from './shell';

// The Node's "Node shell" as the page gives it: unavailable with a short reason, else one press that opens the host's terminal and then asks the host to start it. The host asks the person (`node-shell-start` has a
// confirmation), so the page draws no question of its own; the backend holds the terminal until the yes. What did not start is said in the header, and the waiting terminal is told.

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({ ...(await load<typeof runtime>()), extensionRootOf: vi.fn(), runAction: vi.fn(), callAction: vi.fn() }));

const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const panel = { logs: { open: vi.fn() }, terminal: { open } } as unknown as PanelHostV1;
const root = Object.freeze({}) as runtime.ExtensionRootV1;
const nodeOf = (os: string) => hostRecord({ apiVersion: 'v1', kind: 'Node', metadata: { name: 'kind-worker', uid: 'node-uid', labels: { 'kubernetes.io/os': os } }, status: {} }, undefined, 'k8s:/nodes');
const NODE = nodeOf('linux');
const WINDOWS = nodeOf('windows');
const vouched = new Set([NODE, WINDOWS]);
let settings = accessorOf();
const input = (over: Partial<KindSessionInput> = {}): KindSessionInput => ({
  name: 'kind-worker',
  panel,
  settings: settings.accessor,
  record: NODE,
  plugin: 'kubernetes',
  route: { page: 'node', connection: NODE.route.connection, params: { name: 'kind-worker' } },
  namespace: undefined,
  scope: 'kind-test',
  ...over,
});

function Page(props: KindSessionInput) {
  const { commands, dialog, operation } = useNodeShell(props);
  const button = commands?.secondary?.[0];
  return (
    <>
      {button && <Button disabledReason={button.disabledReason} onClick={button.onSelect}>{button.label}</Button>}
      {dialog}
      {operation && <output aria-label={operation.title}>{operation.text}<Button onClick={operation.onDismiss}>Dismiss</Button></output>}
    </>
  );
}
const mount = (over: Partial<KindSessionInput> = {}) => render(<Page {...input(over)} />);
const press = (name = 'Node shell') => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const said = () => screen.queryByRole('status', { name: 'Node shell' })?.textContent?.replace(/Dismiss$/u, '');
/** The value the press made for its terminal. */
const terminalOf = (call = 0) => open.mock.calls[call]![0].params!.terminal!;
const cancels = () => vi.mocked(runtime.callAction).mock.calls.map(([{ request }]) => [request.action, runtime.valueToJSON(request.input)]);

beforeEach(() => {
  settings = accessorOf();
  open.mockReset().mockResolvedValue(undefined);
  vi.mocked(runtime.runAction).mockReset().mockResolvedValue({ status: 'ok', value: runtime.jsonToValue({}) });
  vi.mocked(runtime.callAction).mockReset().mockResolvedValue(runtime.jsonToValue({}));
  vi.mocked(runtime.extensionRootOf).mockImplementation((record) => (vouched.has(record) ? root : undefined));
});

describe('Node shell: whether it is available', () => {
  it.each([
    ['a host with no resource shell', { panel: { logs: { open: vi.fn() } } as unknown as PanelHostV1 }, 'Not in this version'],
    ['a host with no shell and no Node: the host\'s lack comes first', { panel: undefined, record: undefined }, 'Not in this version'],
    ['a host that cannot say what the Pod would run', { settings: undefined }, 'Not in this version'],
    ['no verified, current Node: not connected, or read again', { record: undefined }, 'Not connected'],
    ['a Node the host does not vouch for', { record: structuredClone(NODE) }, 'Not connected'],
    ['a Node that is not Linux', { record: WINDOWS }, 'Linux nodes only'],
  ])('is unavailable on %s, says so in a few words, and does nothing when chosen', (_, over, reason) => {
    mount(over);
    const button = screen.getByRole('button', { name: 'Node shell' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(reason);
    fireEvent.click(button);
    expect(open).not.toHaveBeenCalled();
    expect(runtime.runAction).not.toHaveBeenCalled();
  });
});

describe('Node shell: the host asks, after the terminal is open', () => {
  it('opens the terminal in the press, draws no question of its own, and then asks the host to start it with the image and namespace of this connection', async () => {
    settings = accessorOf(held({ node_shell_image: 'alpine:3.22' }));
    const opened = Promise.withResolvers<void>();
    open.mockReturnValue(opened.promise);
    mount();
    press();
    // The host opens a terminal only from a user action: nothing is awaited before it.
    expect(open).toHaveBeenCalledTimes(1);
    const terminal = terminalOf();
    expect(terminal).toMatch(/^[0-9a-f]{8}$/u);
    expect(open.mock.calls[0]![0]).toEqual({ record: NODE, route: { page: 'node', params: { name: 'kind-worker', terminal } }, params: { terminal } });
    expect(screen.queryByRole('dialog')).toBeNull();
    await settle();
    expect(runtime.runAction).not.toHaveBeenCalled();

    opened.resolve();
    await settle();
    expect(settings.read).toHaveBeenCalledExactlyOnceWith(NODE.route.connection);
    expect(runtime.runAction).toHaveBeenCalledTimes(1);
    const [{ pluginID, request }] = vi.mocked(runtime.runAction).mock.calls[0]!;
    expect([pluginID, request.action, request.route, request.reference]).toEqual(['kubernetes', 'node-shell-start', NODE.route, NODE.record.reference]);
    expect(runtime.valueToJSON(request.input)).toEqual({ terminal, image: 'alpine:3.22', namespace: 'kube-system' });
    expect(cancels()).toEqual([]);
    expect(said()).toBeUndefined();
  });

  const ALREADY = 'Omniview is already asking about this Node’s shell. Answer that question first.';
  /** A question the person has not answered: what the host was asked with, and the way to answer. */
  const unanswered = () => {
    const answer = Promise.withResolvers<runtime.ActionOutcome>();
    vi.mocked(runtime.runAction).mockReturnValueOnce(answer.promise);
    return answer;
  };
  /** What the backend says of a waiting terminal. */
  const stillWaits = (waiting: boolean) => {
    vi.mocked(runtime.callAction).mockImplementation(({ request }) => Promise.resolve(runtime.jsonToValue(request.action === 'kubernetes.node-shell-waiting.v1' ? { waiting } : {})));
  };
  const OK = { status: 'ok', value: runtime.jsonToValue({}) } as const;

  it('says that the question is open on a second press, and asks nothing more until it is answered', async () => {
    const answer = unanswered();
    stillWaits(true);
    mount();
    press();
    press(); // before the terminal is open: there is nothing to look for yet
    await settle();
    expect(said()).toBe(ALREADY);
    press();
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    expect(runtime.runAction).toHaveBeenCalledTimes(1);
    expect(said()).toBe(ALREADY);
    expect(cancels()).toEqual([['kubernetes.node-shell-waiting.v1', { terminal: terminalOf() }]]);
    expect(vi.mocked(runtime.runAction).mock.calls[0]![0].signal?.aborted).toBe(false);
    answer.resolve(OK);
    await settle();
    expect(said()).toBeUndefined();
    press();
    await settle();
    expect(runtime.runAction).toHaveBeenCalledTimes(2);
    expect(terminalOf(1)).not.toBe(terminalOf(0));
  });

  it('withdraws the question of a terminal that was closed, and asks a new one', async () => {
    const answer = unanswered();
    stillWaits(false);
    mount();
    press();
    await settle();
    const { signal } = vi.mocked(runtime.runAction).mock.calls[0]![0];
    expect(signal?.aborted).toBe(false);
    press();
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    expect(runtime.runAction).toHaveBeenCalledTimes(2);
    // The old question ends as the host ends a withdrawn one: the person is told nothing of it.
    answer.resolve({ status: 'cancelled' });
    await settle();
    expect(said()).toBeUndefined();
    expect(cancels()).toEqual([['kubernetes.node-shell-waiting.v1', { terminal: terminalOf() }]]);
  });

  it('says in one sentence, in the header and to the terminal, that the person could not be asked', async () => {
    // The host's own code for it: its words are not read, and may change.
    vi.mocked(runtime.runAction).mockResolvedValue({ status: 'error', code: 'CONFIRMATION_UNAVAILABLE', message: 'any words' });
    mount();
    press();
    await settle();
    expect(said()).toBe('Not started: Omniview could not ask for a confirmation.');
    expect(cancels()).toEqual([['kubernetes.node-shell-cancel.v1', { terminal: terminalOf(), reason: 'unasked' }]]);
  });

  it('opens and asks nothing more when the page is hidden and shown again', async () => {
    // The host keeps a page that was left in an `Activity`: its state stays, and its effects run again when it is shown.
    const shown = (mode: 'visible' | 'hidden') => <Activity mode={mode}><Page {...input()} /></Activity>;
    const view = render(shown('visible'));
    press();
    await settle();
    for (let visit = 0; visit < 2; visit += 1) {
      view.rerender(shown('hidden'));
      view.rerender(shown('visible'));
      await settle();
    }

    expect(open).toHaveBeenCalledTimes(1);
    expect(runtime.runAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['answers the host gives without asking', { status: 'denied', code: 'PAUSED', retryAfterSeconds: 21 }, 'No Node shell was started: Omniview did not ask, after your last answers. Try again in 21 seconds.'],
    ['a refusal of the host\'s rules', { status: 'denied', code: 'FORBIDDEN' }, 'No Node shell was started: Omniview does not allow it here.'],
    ['a question the host withdrew', { status: 'cancelled' }, 'The request was stopped. If the terminal names no Pod, none was created.'],
    ['a terminal that is gone', { status: 'error', code: 'CONFLICT', message: 'private words' }, 'No Node shell was started: its terminal was closed, or the terminal says why.'],
    ['a source that is away, as an older host says of a question too', { status: 'error', code: 'UNAVAILABLE', message: 'The confirmation window is unavailable.' }, 'The Node shell may not have started. If the terminal names no Pod, none was created.'],
    ['a failure that says nothing of the Pod', { status: 'error', code: 'TIMEOUT', message: 'private words' }, 'The Node shell may not have started. If the terminal names no Pod, none was created.'],
  ] as const)('after %s: says it in the header and tells the waiting terminal', async (_, outcome, words) => {
    vi.mocked(runtime.runAction).mockResolvedValue(outcome);
    mount();
    press();
    await settle();
    expect(said()).toBe(words);
    expect(cancels()).toEqual([['kubernetes.node-shell-cancel.v1', { terminal: terminalOf() }]]);
    press('Dismiss');
    expect(said()).toBeUndefined();
  });

  // A person who cancels the question they were just shown knows what they did; the next press asks again.
  it('says nothing in the header after the person\'s own No, and tells the waiting terminal', async () => {
    vi.mocked(runtime.runAction).mockResolvedValue({ status: 'denied' });
    mount();
    press();
    await settle();
    expect(said()).toBeUndefined();
    expect(cancels()).toEqual([['kubernetes.node-shell-cancel.v1', { terminal: terminalOf() }]]);
  });

  it('adds nothing in the header when the terminal has said why no shell was started', async () => {
    vi.mocked(runtime.runAction).mockResolvedValue({ status: 'error', code: 'CONFLICT', message: 'No Node shell was started. The terminal says why.' });
    mount();
    press();
    await settle();
    expect(said()).toBeUndefined();
  });

  it.each([
    ['refused', () => Promise.resolve({ ok: false, reason: 'failed' } as const)],
    ['broken', () => Promise.reject(new Error('private words'))],
    ['without the settings', () => Promise.resolve(held({}, { settings: [] }))],
  ])('asks nothing and tells the terminal when the read of the settings is %s', async (_, read) => {
    settings.read.mockImplementation(read);
    mount();
    press();
    await settle();
    expect(runtime.runAction).not.toHaveBeenCalled();
    expect(said()).toBe('No Node shell was started: the image and namespace of this connection could not be read.');
    expect(cancels()).toEqual([['kubernetes.node-shell-cancel.v1', { terminal: terminalOf() }]]);
  });

  it('asks nothing when the host opens no terminal, and says so without its words until the next try', async () => {
    open.mockRejectedValueOnce(new Error('sensitive backend detail'));
    mount();
    press();
    await settle();
    expect(said()).toBe('Could not open shell');
    expect(runtime.runAction).not.toHaveBeenCalled();
    // The host does not say why: the page reads the Node, to see whether the person may.
    expect(cancels()).toEqual([['get-conditions', {}]]);
    press();
    await settle();
    expect(said()).toBeUndefined();
  });

  it.each([
    ['may not get the Node', { code: 'FORBIDDEN', title: 'Access denied', message: 'private words' }, 'Could not open shell: a Node shell needs the right to get nodes, and you do not have it.'],
    ['cannot say whether the person may', { code: 'UNAVAILABLE', title: 'Unavailable', message: 'private words' }, 'Could not open shell'],
  ])('says why no terminal opened when the cluster says that the person %s', async (_, refusal, words) => {
    open.mockRejectedValueOnce(new Error('refused'));
    vi.mocked(runtime.callAction).mockRejectedValue(refusal);
    mount();
    press();
    await settle();
    expect(said()).toBe(words);
    expect(runtime.runAction).not.toHaveBeenCalled();
  });
});
