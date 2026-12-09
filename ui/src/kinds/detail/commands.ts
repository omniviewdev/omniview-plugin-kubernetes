import type { PageHeaderCommands, PageHeaderMenuItem } from '@omniviewdev/kit';

import type { KindActions, KindCommands, KindMenuItem, KindPageActions } from '../definition';

// The commands of an object's header, laid out as the mock lays them out for the kind (MOCK k8s-resource.js `LAYOUT`; K59: Scale, Restart, Logs, Delete, and the overflow menu) and offered with the kit's
// pattern for a command that cannot be used yet: it stays where the design puts it, keeps its focus, does nothing, and the reason is its description and is written once in the identity line (design 14
// P2, 04 DR1). The kit does not call a command that has a reason. A command with a backend has an action (`KindActions`): the one place a real action replaces a command is here, command by command
// (the status file of the step says what each other command needs). An item of the overflow menu is replaced the same way, by the entries a kind's hook makes for it (`KindPageActions.menu`).

/** Whether the layout has a labelled command with no action: the primary one, a secondary, the danger one. */
const hasUnavailable = ({ primary, secondary = [], danger }: KindCommands, actions: KindActions) => [primary, ...secondary, danger].some((command) => command !== undefined && !Object.hasOwn(actions, command.id));

/** `Not in this version`: the reason of each labelled command that has no action, which the identity line prints once, as a label and never a sentence that names them. Nothing for a kind that lays out none. */
export function reasonOf(commands: KindCommands | undefined, actions: KindActions = {}): string | undefined {
  return commands !== undefined && hasUnavailable(commands, actions) ? 'Not in this version' : undefined;
}

/**
 * The header's commands for the layout: each one with an action does it, each other is unavailable with its reason. A kind that lays out none has no commands but the page's own Refresh. An item of the menu is
 * disabled, with the reason the layout states for it (a Logs that a CronJob never has), or with none; unless the kind's hook made entries for it (`entries`, by the item's id), which take its place.
 */
export function unavailableCommands(layout: KindCommands | undefined, actions: KindActions = {}, entries: NonNullable<KindPageActions['menu']> = {}): Omit<PageHeaderCommands, 'utility'> | undefined {
  const disabledReason = reasonOf(layout, actions);
  if (layout === undefined) {
    return undefined;
  }

  // The kit never calls a command that has a reason: there is nothing here for a click to do.
  const none = (): void => undefined;
  const item = ({ id, label, disabledReason: stated }: KindMenuItem): readonly PageHeaderMenuItem[] => {
    const made = Object.hasOwn(entries, id) ? entries[id] : [];
    return made.length === 0 ? [{ id, label, onSelect: none, disabled: stated ?? true }] : made;
  };
  const command = ({ id, label }: { readonly id: string; readonly label: string }) => (Object.hasOwn(actions, id) ? { id, label, ...actions[id] } : { id, label, onSelect: none, ...(disabledReason === undefined ? {} : { disabledReason }) });
  const commands: Omit<PageHeaderCommands, 'utility'> = {
    ...(layout.primary === undefined ? {} : { primary: command(layout.primary) }),
    ...(layout.secondary === undefined || layout.secondary.length === 0 ? {} : { secondary: layout.secondary.map(command) }),
    ...(layout.danger === undefined ? {} : { danger: command(layout.danger) }),
    ...(layout.menu === undefined || layout.menu.length === 0 ? {} : { menu: layout.menu.flatMap(item) }),
  };
  return Object.keys(commands).length === 0 ? undefined : commands;
}
