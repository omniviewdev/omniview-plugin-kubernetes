import type { LogTargetV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';

// The Logs command of a resource's header, for a Pod and for every workload alike: what pressing it does, and why it cannot be pressed. It asks the host, through the panel handle the host gave the page (`ctx.panel`), to
// open a session in ITS Logs tool for the target the resource made (`openLogs`, `./session.ts`). A host that predates the handle leaves it absent, and the contract's rule is that a plugin that needs it tests for it: the
// command then says so, in the kit's pattern for a command that cannot be used (it stays where the design puts it, keeps its focus, does nothing, and the reason is its description).

/** Why Logs cannot be pressed on a host that gave the page no panel handle (a host from before P1b-3a): the sentence the contract's spec for this step gives. */
export const NO_PANEL = 'This version of Omniview cannot show logs here.';

/** What the header's command needs: the callback and, when it cannot be pressed, why. The reason is absent (never `undefined` as a value) when there is none. */
export type LogsCommand = {
  readonly onSelect: () => void;
  readonly disabledReason?: string | undefined;
};

/**
 * The Logs command of one resource, given what it opens or why it cannot: a function that makes the target, or the sentence that says the resource has no logs now. The host's reason comes first: a host that cannot show
 * logs cannot show them when the resource has some either. The target is made when the command is pressed, not when the page renders. Pressing it again for the same resource asks the host again with the same descriptor id;
 * what the host does with a resource that already has a session is the host's (it shows that one: a target whose session is starting or running is not opened again).
 */
export function logsCommand(panel: PanelHostV1 | undefined, target: string | (() => LogTargetV1)): LogsCommand {
  const reason = panel === undefined ? NO_PANEL : typeof target === 'string' ? target : undefined;
  return {
    onSelect: () => {
      if (panel === undefined || typeof target === 'string') {
        return;
      }

      // `undefined` is the host saying it could not (the plugin is not live, the session could not be made): its console has the reason, and there is no surface for a plugin to say more.
      panel.logs.open(target());
    },
    ...(reason === undefined ? {} : { disabledReason: reason }),
  };
}
