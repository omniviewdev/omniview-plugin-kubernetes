import { Button } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PanelHostV1 } from '../../contract/v1';
import type { KindActionsInput } from '../definition';
import { hostRecord } from '../testing';

import { useNodeShell } from './shell';

// The Node's "Node shell" as the page gives it: unavailable with a short reason, else a confirmation that opens nothing by itself, and on Open the host's shell for the Node, once, from the verified record, with the
// route and no parameters. The command is the kit's button (a reason stays a description and does nothing), and the page's own part draws the hook's dialog and operation.

vi.mock('@omniviewdev/runtime/ui/v1', async (load) => ({ ...(await load<typeof runtime>()), extensionRootOf: vi.fn() }));

const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const panel = { logs: { open: vi.fn() }, terminal: { open } } as unknown as PanelHostV1;
const root = Object.freeze({}) as runtime.ExtensionRootV1;
const nodeOf = (os: string, status: object = { nodeInfo: { kubeletVersion: 'v1.35.0' } }) => hostRecord({ apiVersion: 'v1', kind: 'Node', metadata: { name: 'kind-worker', labels: { 'kubernetes.io/os': os } }, status }, undefined, 'k8s:/nodes');
const NODE = nodeOf('linux');
const [WINDOWS, BARE] = [nodeOf('windows'), nodeOf('linux', {})];
const vouched = new Set([NODE, WINDOWS, BARE]);
const input = (over: Partial<KindActionsInput> = {}): KindActionsInput => ({ page: 'node', name: 'kind-worker', panel, record: NODE, ...over });

function Page(props: KindActionsInput) {
  const { actions, dialog, operation } = useNodeShell(props);
  const { onSelect, disabledReason } = actions['node-shell'];
  return (
    <>
      <Button disabledReason={disabledReason} onClick={onSelect}>Node shell</Button>
      {dialog}
      {operation && <output aria-label={operation.title}>{operation.text}<Button onClick={operation.onDismiss}>Dismiss</Button></output>}
    </>
  );
}
const mount = (over: Partial<KindActionsInput> = {}) => render(<Page {...input(over)} />);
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
  it('asks first: names the Node, labels what the Pod is, starts on Cancel; then Open opens the host\'s shell once, with the Node\'s identity and no parameters', () => {
    mount();
    press('Node shell');
    const dialog = screen.getByRole('dialog', { name: 'Open a shell on kind-worker?' });
    expect(within(dialog).getByText('Privileged')).toHaveAttribute('data-ov-tone', 'warning');
    expect(within(dialog).getByText('Host PID · Host network')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
    const button = within(dialog).getByRole('button', { name: 'Open shell' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0].record).toBe(NODE);
    expect(open.mock.calls[0]?.[0]).toEqual({ record: NODE, route: { page: 'node', params: { name: 'kind-worker' } } });
    expect(screen.queryByRole('dialog')).toBeNull();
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

  it('opens nothing when the host has retired its witness of the Node since the confirmation was drawn', () => {
    mount();
    press('Node shell');
    vouched.delete(NODE);
    press('Open shell');
    expect(open).not.toHaveBeenCalled();
  });

  it('stays while the Node is read again, with Open unavailable and saying why, and opens only once the Node is current', () => {
    const { rerender } = mount();
    press('Node shell');
    rerender(<Page {...input({ record: undefined })} />);
    expect(screen.getByRole('button', { name: 'Open shell' })).toHaveAccessibleDescription('Not connected');
    press('Open shell');
    expect(open).not.toHaveBeenCalled();
    rerender(<Page {...input()} />);
    press('Open shell');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('says a refusal of the host in the header without its words, until it is dismissed or the next try', async () => {
    open.mockRejectedValue(new Error('sensitive backend detail'));
    mount();
    press('Node shell');
    press('Open shell');
    expect(await screen.findByRole('status', { name: 'Open shell' })).toHaveTextContent(/^Could not open shell/);
    press('Dismiss');
    expect(screen.queryByRole('status')).toBeNull();
    press('Node shell');
    press('Open shell');
    await screen.findByRole('status');
    open.mockResolvedValue(undefined);
    press('Node shell');
    press('Open shell');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
