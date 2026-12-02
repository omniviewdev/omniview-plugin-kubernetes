import { describe, expect, it, vi } from 'vitest';

import { notAvailableYet, podCommands, type PodAction } from './commands';

// The commands of a Pod's header, in the mock's order for a Pod (MOCK k8s-resource.js `LAYOUT.Pod`): Logs, Shell, Delete; the overflow menu holds Forward port, Debug container, Events and
// Copy name. Logs, Shell, Delete and Forward port come from the live page; other entries remain unavailable. A command that acts on one container offers the containers from its own button (a `menu`);
// the overflow menu holds none of them, and holds the ports of Forward port as one submenu.

const logs = { onSelect: vi.fn() };
const noForward = { entries: [] };
const shell = { button: { id: 'shell', label: 'Shell', onSelect: vi.fn() } };
const remove = { onSelect: vi.fn() };

describe('podCommands: the one order the design allows', () => {
  const commands = podCommands(vi.fn(), logs, noForward, shell, remove);

  it('has Logs as the primary, Shell as the one secondary and Delete as the danger command; Refresh is the page\'s, not here', () => {
    expect(commands.primary?.label).toBe('Logs');
    expect(commands.secondary?.map((command) => command.label)).toEqual(['Shell']);
    expect(commands.danger?.label).toBe('Delete');
    expect(commands).not.toHaveProperty('utility');
  });

  it('has the four items of the overflow menu, none of which repeats a button', () => {
    expect(commands.menu?.map((item) => item.label)).toEqual(['Forward port…', 'Debug container…', 'Events', 'Copy name']);
    const buttons = new Set([commands.primary?.id, ...(commands.secondary ?? []).map((command) => command.id), commands.danger?.id]);
    for (const item of commands.menu ?? []) {
      expect(buttons.has(item.id), item.id).toBe(false);
    }
  });

  it('preserves the availability of its Shell and Delete actions', () => {
    expect(commands.secondary?.[0]).toBe(shell.button);
    expect(commands.danger?.disabledReason).toBeUndefined();
  });

  it('has Logs as the command it was given: it is the page\'s, so it says nothing of being unavailable unless the page says so', () => {
    expect(commands.primary).toEqual({ id: 'logs', label: 'Logs', onSelect: logs.onSelect });
    expect(commands.primary).not.toHaveProperty('disabledReason');
    const refused = podCommands(
      vi.fn(),
      {
        onSelect: logs.onSelect,
        disabledReason: 'This version of Omniview cannot show logs here.',
      },
      noForward,
      shell,
      remove,
    );
    expect(refused.primary?.disabledReason).toBe('This version of Omniview cannot show logs here.');
    expect(refused.primary?.onSelect).toBe(logs.onSelect);
  });

  it('gives Logs the containers the page offers as the menu of its button, and nothing else of it changes', () => {
    const menu = [{ kind: 'action', id: 'logs:all', label: 'All containers', onSelect: vi.fn() }] as const;
    const { primary } = podCommands(vi.fn(), { onSelect: logs.onSelect, menu }, noForward, shell, remove);
    expect(primary).toEqual({ id: 'logs', label: 'Logs', onSelect: logs.onSelect, menu });
    expect(primary?.menu).toBe(menu);
  });

  it('gives the Shell button as it is, menu and all, and puts no container of it in the overflow menu', () => {
    const button = {
      id: 'shell',
      label: 'Shell',
      onSelect: vi.fn(),
      menu: [{ kind: 'group', id: 'shell:containers', label: 'Containers', items: [{ kind: 'action', id: 'shell:app', label: 'app', onSelect: vi.fn() }] }],
    } as const;
    const { secondary, menu } = podCommands(vi.fn(), logs, noForward, { button }, remove);
    expect(secondary).toEqual([button]);
    expect(secondary?.[0]).toBe(button);
    expect(menu?.map((item) => item.label)).toEqual(['Forward port…', 'Debug container…', 'Events', 'Copy name']);
  });

  it('keeps every menu item unavailable: it stays in the menu, announced as such, and does nothing', () => {
    for (const item of commands.menu ?? []) {
      expect(item.disabled, item.id).toBe(true);
    }
  });
});

describe('podCommands: where an invoked command reports', () => {
  it('routes each stub and each menu item to the one place the real actions replace, with its own name, and Logs to the page\'s own', () => {
    const invoked: PodAction[] = [];
    const open = vi.fn();
    const commands = podCommands(
      (action) => {
        invoked.push(action);
      },
      { onSelect: open },
      noForward,
      shell,
      remove,
    );
    for (const command of [commands.primary, ...(commands.secondary ?? []), commands.danger]) {
      command?.onSelect();
    }

    for (const item of commands.menu ?? []) {
      item.onSelect?.();
    }

    expect(open).toHaveBeenCalledTimes(1);
    expect(shell.button.onSelect).toHaveBeenCalledOnce();
    expect(remove.onSelect).toHaveBeenCalledOnce();
    expect(invoked).toEqual(['forward-port', 'debug', 'events', 'copy-name']);
  });

  it('has a stub that does nothing yet and takes every action that is not wired', () => {
    for (const action of ['forward-port', 'debug', 'events', 'copy-name'] as const) {
      expect(notAvailableYet(action)).toBeUndefined();
    }
  });
});

describe('podCommands: Forward port', () => {
  const action = (index: number, label: string) => ({ kind: 'action', id: `forward-port:${String(index)}`, label, onSelect: vi.fn(), disabled: false }) as const;
  const submenu = { id: 'forward-port', label: 'Forward port', items: [action(0, 'Forward port 8080 (http)'), action(1, 'Forward port 9090')] };

  it('puts the one submenu entry it was given where Forward port… is, in place of it: its ports act, so it is not unavailable and has no ellipsis', () => {
    const { menu } = podCommands(vi.fn(), logs, { entries: [submenu] }, shell, remove);
    expect(menu?.map((item) => item.label)).toEqual(['Forward port', 'Debug container…', 'Events', 'Copy name']);
    expect(menu?.[0]).toBe(submenu);
    expect(menu?.slice(1).map((item) => item.disabled)).toEqual([true, true, true]);
  });

  it('puts the one flat entry it was given in the same place', () => {
    const flat = { id: 'forward-port:0', label: 'Forward port 8080 (http)', onSelect: vi.fn(), disabled: false };
    const { menu } = podCommands(vi.fn(), logs, { entries: [flat] }, shell, remove);
    expect(menu?.map((item) => item.label)).toEqual(['Forward port 8080 (http)', 'Debug container…', 'Events', 'Copy name']);
    expect(menu?.[0]).toBe(flat);
  });

  it('keeps Forward port… as the unavailable item it was when it was given no entry: a Pod with no TCP port to forward, or a host with no ports member', () => {
    const { menu } = podCommands(vi.fn(), logs, noForward, shell, remove);
    expect(menu?.[0]).toMatchObject({ id: 'forward-port', label: 'Forward port…', disabled: true });
  });
});
