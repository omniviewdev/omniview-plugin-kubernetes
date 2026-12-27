// The items of a row's menu as they are named without a row. A list declares them (`rowActions`), so that the host can offer them as buttons a person adds to the rows, and the menus of `rowActions.tsx` are made of the same.
// This module imports nothing: the kinds' definitions read it as they are made.

export const LOGS = { id: 'logs', label: 'Logs', icon: 'scroll-text' } as const;
export const SHELL = { id: 'shell', label: 'Shell', icon: 'square-terminal' } as const;
export const DEBUG = { id: 'debug', label: 'Debug…', icon: 'wrench' } as const;
export const NODE_SHELL = { id: 'node-shell', label: 'Node shell…', icon: 'square-terminal' } as const;

/** What `podRowMenu`, `logsRowMenu` and `nodeRowMenu` give. */
export const POD_ROW_ACTIONS = [LOGS, SHELL, DEBUG] as const;
export const LOGS_ROW_ACTIONS = [LOGS] as const;
export const NODE_ROW_ACTIONS = [NODE_SHELL] as const;
