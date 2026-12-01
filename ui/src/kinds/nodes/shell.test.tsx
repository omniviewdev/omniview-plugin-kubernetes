import { Button } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PanelHostV1 } from '../../contract/v1';
import type { KindActionsInput } from '../definition';
import { hostRecord } from '../testing';

import { useNodeShell } from './shell';

// The Node's "Node shell" as the page gives it: unavailable with a short reason, else a confirmation that opens nothing by itself, and on Open the host's shell for the Node, once, from the verified record,
// with the route and no parameters (the backend wants nothing else).

vi.mock('@omniviewdev/runtime/ui/v1', async (load) => ({ ...(await load<typeof runtime>()), extensionRootOf: vi.fn() }));

const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>();
const panel = { logs: { open: vi.fn() }, terminal: { open } } as unknown as PanelHostV1;
const root = Object.freeze({}) as runtime.ExtensionRootV1;
const nodeOf = (os: string) => hostRecord({ apiVersion: 'v1', kind: 'Node', metadata: { name: 'kind-worker', labels: { 'kubernetes.io/os': os } } }, undefined, 'k8s:/nodes');
const NODE = nodeOf('linux');
const WINDOWS = nodeOf('windows');
const vouched = new Set([NODE, WINDOWS]);
const input = (over: Partial<KindActionsInput> = {}): KindActionsInput => ({ page: 'node', name: 'kind-worker', panel, record: NODE, ...over });

/** The page's part: the command as the kit's button draws it (a reason stays a description and does nothing), what the hook asks in, and what it says of a failure. */
function Page(props: KindActionsInput) {
  const { actions, dialog, operation } = useNodeShell(props);
  const { onSelect, disabledReason } = actions['node-shell'];
  return (
    <>
      <Button disabledReason={disabledReason} onClick={onSelect}>Node shell</Button>
      {dialog}
      {operation && <output aria-label={operation.title} data-state={operation.state}>{operation.text}<Button onClick={operation.onDismiss}>Dismiss</Button></output>}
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
  it('is available for the verified, current Node on a host that has the shell', () => {
    mount();
    expect(screen.getByRole('button', { name: 'Node shell' })).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['a host with no resource shell', { panel: { logs: { open: vi.fn() } } as unknown as PanelHostV1 }, 'Not in this version'],
    ['a host with no shell and no Node: the host\'s lack comes first', { panel: undefined, record: undefined }, 'Not in this version'],
    ['no verified, current Node: not connected, or read again', { record: undefined }, 'Not connected'],
    ['a Node the host does not vouch for', { record: structuredClone(NODE) }, 'Not connected'],
    ['a Node that is not Linux', { record: WINDOWS }, 'Linux nodes only'],
  ])('is unavailable on %s, says so in a few words, and does nothing when chosen', (_, over, reason) => {
    mount(over);
    const button = screen.getByRole('button', { name: 'Node shell' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(reason);
    press('Node shell');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });
});

describe('Node shell: the confirmation, every time', () => {
  it('names the Node, labels what the Pod is, and starts on Cancel; choosing the command opens nothing', () => {
    mount();
    press('Node shell');
    const dialog = screen.getByRole('dialog', { name: 'Open a shell on kind-worker?' });
    expect(within(dialog).getByText('Privileged')).toHaveAttribute('data-ov-tone', 'warning');
    expect(within(dialog).getByText('Host PID · Host network')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Open shell' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
  });

  it('leaves with nothing opened on Cancel, on Close and on Escape, and asks again the next time', () => {
    mount();
    for (const leave of [() => { press('Cancel'); }, () => { press('Close'); }, () => { fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true })); }]) {
      press('Node shell');
      leave();
      expect(screen.queryByRole('dialog')).toBeNull();
    }

    expect(open).not.toHaveBeenCalled();
  });

  it('opens the host\'s shell once on Open, with the Node\'s identity and no parameters, and closes', () => {
    mount();
    press('Node shell');
    const button = screen.getByRole('button', { name: 'Open shell' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0].record).toBe(NODE);
    expect(open.mock.calls[0]?.[0]).toEqual({ record: NODE, route: { page: 'node', params: { name: 'kind-worker' } } });
    expect(open.mock.calls[0]?.[0]).not.toHaveProperty('params');
    expect(screen.queryByRole('dialog')).toBeNull();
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
    const button = screen.getByRole('button', { name: 'Open shell' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Not connected');
    fireEvent.click(button);
    expect(open).not.toHaveBeenCalled();
    rerender(<Page {...input()} />);
    press('Open shell');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('says a refusal of the host in the header, without the host\'s words, until it is dismissed', async () => {
    open.mockRejectedValueOnce(new Error('sensitive backend detail'));
    mount();
    press('Node shell');
    press('Open shell');
    const said = await screen.findByRole('status', { name: 'Open shell' });
    expect(said).toHaveTextContent('Could not open shell');
    expect(said).not.toHaveTextContent('sensitive');
    press('Dismiss');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('forgets an earlier refusal when it is asked again', async () => {
    open.mockRejectedValueOnce(new Error('refused'));
    mount();
    press('Node shell');
    press('Open shell');
    await screen.findByRole('status');
    press('Node shell');
    press('Open shell');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
