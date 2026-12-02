import { describe, expect, it, vi } from 'vitest';

import type { KindActions, KindCommands } from '../definition';
import { nodeCommands } from '../nodes/detail';
import { hostRecord } from '../testing';

import { reasonOf, unavailableCommands } from './commands';

// The commands of an object's header, as the mock lays them out for the kind (MOCK k8s-resource.js `LAYOUT`; K59), offered with the kit's pattern for a command that cannot be used yet. A command with no backend
// stays where the design puts it, keeps its focus, does nothing, and says why once, in the identity line; one that has an action does it, and says its own reason or none.

const DEPLOYMENT: KindCommands = {
  primary: { id: 'scale', label: 'Scale' },
  secondary: [{ id: 'restart', label: 'Restart' }, { id: 'logs', label: 'Logs' }],
  danger: { id: 'delete', label: 'Delete' },
  menu: [{ id: 'roll-back', label: 'Roll back…' }, { id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }],
};

describe('reasonOf: the short reason the identity line says', () => {
  it('is a label and not a sentence that names the commands: the same for one labelled command and for all of them', () => {
    expect(reasonOf(DEPLOYMENT)).toBe('Not in this version');
    expect(reasonOf({ danger: { id: 'delete', label: 'Delete' } })).toBe('Not in this version');
  });

  it('is nothing while every labelled command has an action, for the menu\'s items alone, for a kind that lays out none, and for none given', () => {
    const act = { onSelect: vi.fn() };
    expect(reasonOf(DEPLOYMENT, { scale: act, restart: act, logs: act, delete: act })).toBeUndefined();
    expect(reasonOf({ menu: [{ id: 'events', label: 'Events' }] })).toBeUndefined();
    expect(reasonOf({})).toBeUndefined();
    expect(reasonOf(undefined)).toBeUndefined();
  });

  it('leaves the Node page\'s header with that label and no sentence: Cordon, Drain… and Delete say it, and Node shell says its own reason, or none', () => {
    const commands = unavailableCommands(nodeCommands(hostRecord({ metadata: { name: 'kind-worker' } })), { 'node-shell': { onSelect: vi.fn() } });
    expect([commands?.primary, commands?.secondary?.[0], commands?.danger].map((command) => command?.disabledReason)).toEqual(['Not in this version', 'Not in this version', 'Not in this version']);
    expect(commands?.secondary?.[1]).toMatchObject({ id: 'node-shell', label: 'Node shell' });
    expect(commands?.secondary?.[1]?.disabledReason).toBeUndefined();
    expect(JSON.stringify(commands)).not.toMatch(/not available yet|Cordon, Drain/);
  });
});

describe('unavailableCommands', () => {
  const commands = unavailableCommands(DEPLOYMENT);

  it('has each labelled command in the one order the design allows, each with the reason and none with an action to take', () => {
    const reason = 'Not in this version';
    expect(commands?.primary).toMatchObject({ id: 'scale', label: 'Scale', disabledReason: reason });
    expect(commands?.secondary?.map((command) => [command.id, command.label, command.disabledReason])).toEqual([['restart', 'Restart', reason], ['logs', 'Logs', reason]]);
    expect(commands?.danger).toMatchObject({ id: 'delete', label: 'Delete', disabledReason: reason });
  });

  it('has each item of the menu, disabled', () => {
    expect(commands?.menu?.map((item) => [item.id, item.label, item.disabled])).toEqual([['roll-back', 'Roll back…', true], ['events', 'Events', true], ['copy-name', 'Copy name', true]]);
  });

  it('gives an item of the menu the reason the kind states for it: an entry that cannot be used for the kind at all says so, and the others only that they are disabled', () => {
    const stated = unavailableCommands({ menu: [{ id: 'logs', label: 'Logs', disabledReason: 'Logs are not available for a CronJob.' }, { id: 'events', label: 'Events' }] });
    expect(stated?.menu?.map((item) => [item.id, item.disabled])).toEqual([['logs', 'Logs are not available for a CronJob.'], ['events', true]]);
  });

  it('never calls anything when a command is chosen: there is no action behind it', () => {
    expect(() => {
      commands?.primary?.onSelect();
      commands?.secondary?.forEach((command) => {
        command.onSelect();
      });
      commands?.danger?.onSelect();
      commands?.menu?.forEach((item) => {
        item.onSelect();
      });
    }).not.toThrow();
  });

  it('has no member for a command the kind does not lay out', () => {
    expect(unavailableCommands({ danger: { id: 'delete', label: 'Delete' } })).toEqual({
      danger: expect.objectContaining({ id: 'delete' }),
    });
    expect(unavailableCommands(undefined)).toBeUndefined();
    expect(unavailableCommands({})).toBeUndefined();
  });
});

describe('a command that has an action', () => {
  it('does what it is given and says the reason it gives (none, or its own), while the others keep the short reason', () => {
    const run = vi.fn();
    const actions: KindActions = { restart: { onSelect: run }, logs: { onSelect: run, disabledReason: 'Not connected' } };
    const commands = unavailableCommands(DEPLOYMENT, actions);
    const others = 'Not in this version';
    expect(reasonOf(DEPLOYMENT, actions)).toBe(others);
    expect([commands?.primary?.disabledReason, commands?.danger?.disabledReason]).toEqual([others, others]);
    expect(commands?.secondary?.map(({ id, disabledReason }) => [id, disabledReason])).toEqual([['restart', undefined], ['logs', 'Not connected']]);
    commands?.secondary?.[0]?.onSelect();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
