import { Button } from '@omniviewdev/kit';
import type { ConnectionSettingsResultV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Activity } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { accessorOf, held } from '../../connectionSettings.testing';
import { settle } from '../../landing/organization/testing';
import type { KindSessionInput } from '../definition';
import { hostRecord } from '../testing';

import { useNodeShell } from './shell';

// The Node's "Node shell" as the page gives it: unavailable with a short reason, else a confirmation that opens nothing by itself, and on Open the host's shell for the Node, once, from the verified record, with the
// route and no parameters. The command is the kit's button (a reason stays a description and does nothing), and the page's own part draws the hook's dialog and operation.

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({ ...(await load<typeof runtime>()), extensionRootOf: vi.fn() }));

const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const panel = { logs: { open: vi.fn() }, terminal: { open } } as unknown as PanelHostV1;
const root = Object.freeze({}) as runtime.ExtensionRootV1;
const nodeOf = (os: string, status: object = { nodeInfo: { kubeletVersion: 'v1.35.0' } }) => hostRecord({ apiVersion: 'v1', kind: 'Node', metadata: { name: 'kind-worker', labels: { 'kubernetes.io/os': os } }, status }, undefined, 'k8s:/nodes');
const NODE = nodeOf('linux');
const [WINDOWS, BARE] = [nodeOf('windows'), nodeOf('linux', {})];
const vouched = new Set([NODE, WINDOWS, BARE]);
const input = (over: Partial<KindSessionInput> = {}): KindSessionInput => ({
  name: 'kind-worker',
  panel,
  settings: undefined,
  record: NODE,
  plugin: 'kubernetes',
  route: { page: 'node', connection: undefined, params: { name: 'kind-worker' } },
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
const route = (connection: string | undefined): KindSessionInput['route'] => ({ page: 'node', connection, params: { name: 'kind-worker' } });
const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};

beforeEach(() => {
  open.mockReset().mockResolvedValue(undefined);
  vouched.add(NODE);
  vi.mocked(runtime.extensionRootOf).mockImplementation((record) => (vouched.has(record) ? root : undefined));
});

describe('Node shell: whether it is available', () => {
  it.each([
    ['a host with no resource shell', { panel: { logs: { open: vi.fn() } } as unknown as PanelHostV1 }, 'Not in this version'],
    ['a host with no shell and no Node: the host\'s lack comes first', { panel: undefined, record: undefined }, 'Not in this version'],
    ['no verified, current Node: not connected, or read again', { record: undefined }, 'Not connected'],
    ['a Node the host does not vouch for', { record: structuredClone(NODE) }, 'Not connected'],
    ['a Node that is not Linux', { record: WINDOWS }, 'Linux nodes only'],
    ['a Node that says nothing for the Details card to hold the dialog with', { record: BARE }, 'No node info'],
  ])('is unavailable on %s, says so in a few words, and does nothing when chosen', (_, over, reason) => {
    mount(over);
    const button = screen.getByRole('button', { name: 'Node shell' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(reason);
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Node shell: the confirmation, every time', () => {
  it('asks first: names the Node, labels what the Pod is, starts on Cancel; then Open opens the host\'s shell once, with the Node\'s identity and no parameters', async () => {
    mount();
    press('Node shell');
    const dialog = screen.getByRole('dialog', { name: 'Open a shell on kind-worker?' });
    // The kit's chip holds its words in a span of its own, so the tone is on the chip that holds them.
    expect(within(dialog).getByText('Privileged').closest('[data-ov-tone]')).toHaveAttribute('data-ov-tone', 'warning');
    expect(within(dialog).getByText('Host PID · Host network')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
    const button = within(dialog).getByRole('button', { name: 'Open shell' });
    fireEvent.click(button);
    fireEvent.click(button);
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0].record).toBe(NODE);
    expect(open.mock.calls[0]?.[0]).toEqual({ record: NODE, route: { page: 'node', params: { name: 'kind-worker' } } });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens nothing more when the page is hidden and shown again after a confirmed shell', async () => {
    // The host keeps a page that was left in an `Activity`: its state stays, and its effects run again when it is shown.
    const shown = (mode: 'visible' | 'hidden') => <Activity mode={mode}><Page {...input()} /></Activity>;
    const view = render(shown('visible'));
    press('Node shell');
    press('Open shell');
    await settle();
    for (let visit = 0; visit < 2; visit += 1) {
      view.rerender(shown('hidden'));
      view.rerender(shown('visible'));
      await settle();
    }

    expect(open).toHaveBeenCalledTimes(1);
  });

  it('asks the host for the shell only once the focus is back on the command, so that the terminal it opens can take the keyboard', async () => {
    // The host gives a new terminal the keyboard unless the focus moves after it was asked for.
    const focused: Array<Element | null> = [];
    open.mockImplementation(() => {
      focused.push(document.activeElement);
      return Promise.resolve(undefined);
    });
    mount();
    press('Node shell');
    press('Open shell');
    await settle();
    expect(focused).toEqual([screen.getByRole('button', { name: 'Node shell' })]);
  });

  it('leaves with nothing opened on Cancel, Close and Escape, gives the focus back to the command that was pressed, and asks again', async () => {
    mount();
    for (const leave of [() => { press('Cancel'); }, () => { press('Close'); }, () => { fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true })); }]) {
      press('Node shell');
      leave();
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() => { expect(screen.getByRole('button', { name: 'Node shell' })).toHaveFocus(); });
      (document.activeElement as HTMLElement).blur();
    }

    expect(open).not.toHaveBeenCalled();
  });

  it('does not reclaim focus after the user moves on from Cancel', async () => {
    render(<><Page {...input()} /><Button>Next command</Button></>);
    press('Node shell');
    press('Cancel');
    const next = screen.getByRole('button', { name: 'Next command' });
    next.focus();
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;
    expect(next).toHaveFocus();
  });

  it('opens nothing when the host has retired its witness of the Node since the confirmation was drawn', async () => {
    mount();
    press('Node shell');
    vouched.delete(NODE);
    press('Open shell');
    await settle();
    expect(open).not.toHaveBeenCalled();
  });

  it('requires a new confirmation when a replacement Node has the same name', async () => {
    const old = structuredClone(NODE);
    old.record.reference.incarnation = 'original';
    const replacement = structuredClone(old);
    replacement.record.reference.incarnation = 'replacement';
    vi.mocked(runtime.extensionRootOf).mockReturnValue(root);
    const { rerender } = mount({ record: old, route: route('kind-a') });
    press('Node shell');
    rerender(<Page {...input({ record: replacement, route: route('kind-a') })} />);
    press('Open shell');
    await settle();
    expect(open).not.toHaveBeenCalled();

    press('Cancel');
    press('Node shell');
    press('Open shell');
    await settle();
    expect(open).toHaveBeenCalledExactlyOnceWith({ record: replacement, route: { page: 'node', params: { name: 'kind-worker' } } });
  });

  it('stays while the Node is read again, with Open unavailable and saying why, and opens only once the Node is current', async () => {
    const { rerender } = mount();
    press('Node shell');
    rerender(<Page {...input({ record: undefined })} />);
    expect(screen.getByRole('button', { name: 'Open shell' })).toHaveAccessibleDescription('Not connected');
    press('Open shell');
    await settle();
    expect(open).not.toHaveBeenCalled();
    rerender(<Page {...input()} />);
    press('Open shell');
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('says a refusal of the host in the header without its words, until it is dismissed or the next try', async () => {
    open.mockRejectedValue(new Error('sensitive backend detail'));
    mount();
    press('Node shell');
    press('Open shell');
    await settle();
    expect(await screen.findByRole('status', { name: 'Open shell' })).toHaveTextContent(/^Could not open shell/);
    press('Dismiss');
    expect(screen.queryByRole('status')).toBeNull();
    press('Node shell');
    press('Open shell');
    await settle();
    await screen.findByRole('status');
    open.mockResolvedValue(undefined);
    press('Node shell');
    press('Open shell');
    await settle();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('Node shell: what the confirmation says the shell will run', () => {
  const rows = () => Object.fromEntries([...screen.getByRole('dialog').querySelectorAll('dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent]));
  const dashes = () => within(screen.getByRole('dialog')).queryAllByRole('img', { name: 'Reading' });
  const ask = (over: Partial<KindSessionInput>) => {
    mount(over);
    press('Node shell');
  };

  it('shows the Image and the Namespace this connection will use (its own value, else the inherited one), read for this connection each time it opens, with dashes while they are on their way and never what an earlier opening read; Open still sends the identity alone, and nothing is logged', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method));
    const { accessor, read } = accessorOf(held({ node_shell_image: 'busybox:1.35.0' }));
    ask({ settings: accessor, route: route('kind-a') });
    expect(dashes()).toHaveLength(2);
    expect(await screen.findByText('busybox:1.35.0')).toBeInTheDocument();
    expect(rows()).toEqual({ Image: 'busybox:1.35.0', Namespace: 'kube-system' });
    expect(screen.getByRole('dialog').querySelectorAll('[data-ov-wide="true"]')).toHaveLength(2);
    expect(screen.queryByText('Not applied')).toBeNull();
    expect(read).toHaveBeenCalledExactlyOnceWith('kind-a');
    press('Cancel');
    const later = Promise.withResolvers<ConnectionSettingsResultV1>();
    read.mockReturnValueOnce(later.promise);
    press('Node shell');
    expect(dashes()).toHaveLength(2);
    expect(screen.queryByText('busybox:1.35.0')).toBeNull();
    later.resolve(held({ node_shell_namespace: 'ops' }));
    await screen.findByText('ops');
    expect(rows()).toEqual({ Image: 'busybox:1.37.0', Namespace: 'ops' });
    press('Open shell');
    await settle();
    expect(open.mock.calls[0]?.[0]).toEqual({ record: NODE, route: { page: 'node', params: { name: 'kind-worker' } } });
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
  });

  it.each([
    ['the host has no accessor', () => ({ settings: undefined, route: route('kind-a') }), held()],
    ['the page is read in no connection', (settings: NonNullable<KindSessionInput['settings']>) => ({ settings, route: route(undefined) }), held()],
    ['the read is refused', (settings: NonNullable<KindSessionInput['settings']>) => ({ settings, route: route('kind-a') }), { ok: false, reason: 'failed' } as const],
    ['the plugin has no such settings', (settings: NonNullable<KindSessionInput['settings']>) => ({ settings, route: route('kind-a') }), held({}, { settings: [] })],
  ])('is the dialog as it was, with no rows and no word, when %s', async (_, over, answer) => {
    ask(over(accessorOf(answer).accessor));
    await settle();
    const dialog = screen.getByRole('dialog');
    expect([dialog.querySelector('dt'), within(dialog).queryByRole('img')]).toEqual([null, null]);
    expect(within(dialog).queryByText(/Not applied|Plugin not running|Not available/)).toBeNull();
  });

  it('says by the rows that a value is not in effect yet', async () => {
    ask({ settings: accessorOf(held({}, { inSync: false })).accessor, route: route('kind-a') });
    expect(await screen.findByText('Not applied')).toBeInTheDocument();
    expect(rows()).toEqual({ Image: 'busybox:1.37.0', Namespace: 'kube-system' });
  });
});
