import type { LogSessionV1, LogTargetV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it, vi } from 'vitest';

import { logsCommand, NO_PANEL } from './command';

// The Logs command of any resource, which the Pod and the workloads share: what pressing it does, and why it cannot be pressed. It asks the host, through the panel handle the host gave the page
// (`ctx.panel`), to open a session in ITS Logs tool for a target the resource made. A host that predates the handle leaves it absent, and the contract's rule is that a plugin that needs it tests for it: the
// command then says so, in the kit's pattern for a command that cannot be used (it stays where the design puts it, keeps its focus, does nothing, and the reason is its description). The panel handle here is a recorder that answers a session.

const TARGET = { id: 'item/a', title: 'a', open: vi.fn() } as unknown as LogTargetV1;

function handle(answer: LogSessionV1 | undefined = { id: 'session-1', close: vi.fn() }) {
  const open = vi.fn<PanelHostV1['logs']['open']>(() => answer);
  const panel: PanelHostV1 = { logs: { open } };
  return { panel, open };
}

describe('logsCommand: pressed', () => {
  it('asks the host, through the panel handle, to open the target, and has no reason not to', () => {
    const { panel, open } = handle();
    const command = logsCommand(panel, () => TARGET);
    expect(command.disabledReason).toBeUndefined();
    command.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(TARGET);
  });

  it('makes the target when it is pressed and not before: a render of the page makes no descriptor', () => {
    const { panel } = handle();
    const target = vi.fn(() => TARGET);
    const command = logsCommand(panel, target);
    expect(target).not.toHaveBeenCalled();
    command.onSelect();
    command.onSelect();
    expect(target).toHaveBeenCalledTimes(2);
  });

  it('does nothing visible when the host cannot open the session (it says why in its console), and does not throw', () => {
    const { panel, open } = handle();
    open.mockReturnValue(undefined);
    expect(() => {
      logsCommand(panel, () => TARGET).onSelect();
    }).not.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('logsCommand: the reasons it cannot be pressed', () => {
  it('says that this host cannot show logs when it gave the page no panel handle, and opens nothing', () => {
    const target = vi.fn(() => TARGET);
    const command = logsCommand(undefined, target);
    expect(command.disabledReason).toBe(NO_PANEL);
    expect(NO_PANEL).toBe('This version of Omniview cannot show logs here.');
    expect(() => {
      command.onSelect();
    }).not.toThrow();
    expect(target).not.toHaveBeenCalled();
  });

  it('says why the resource has no logs when it is given the reason instead of a target, and never asks the host for a session that can only fail', () => {
    const { panel, open } = handle();
    const command = logsCommand(panel, 'This Deployment has no pods, so it has no logs to read.');
    expect(command.disabledReason).toBe('This Deployment has no pods, so it has no logs to read.');
    command.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('gives the host\'s reason first when both hold: a host that cannot show logs cannot show them when the resource has pods either', () => {
    expect(logsCommand(undefined, 'This Deployment has no pods, so it has no logs to read.').disabledReason).toBe(NO_PANEL);
  });
});
