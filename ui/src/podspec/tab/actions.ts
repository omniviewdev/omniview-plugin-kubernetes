// What the buttons in the panel of a Pod's container press. They are the page's own commands (Logs, Shell and Forward port: `pod/logs/command.ts`, `pod/terminal/command.ts`, `pod/forward/command.ts`), which the header's menus press too, asked for one container
// or one port: so what the panel's button does, and why it cannot, is what the menu's entry says. A template runs nothing and is given none.

/** What a button presses, or why it cannot be pressed: the reason is words for its description, and the press then does nothing. */
export type PaneAction = {
  readonly onSelect: () => void;
  readonly disabledReason?: string | undefined;
};

export type PodPaneActions = {
  /** The logs of one container: any container that ran has them. */
  readonly logs: (container: string) => PaneAction;
  /** A shell in one container; none for a container that no shell opens in (an init container, or a debug container that does not run). */
  readonly shell: (container: string) => PaneAction | undefined;
  /** Debug one running regular container; none for any other. */
  readonly debug: (container: string) => PaneAction | undefined;
  /** The forward of one TCP port of a container of a Pod that runs; none for a port that cannot be forwarded. */
  readonly forward: (container: string, port: number) => PaneAction | undefined;
};
