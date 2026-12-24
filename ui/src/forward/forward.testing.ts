import type { MenuItem, PageHeaderMenuItem } from '@omniviewdev/kit';
import type { PanelHostV1, PortForwardSessionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { fireEvent, render } from '@testing-library/react';
import { createElement, Fragment, type ReactNode } from 'react';
import { vi } from 'vitest';

// Test support only: nothing in the data layer imports this file. The host's panel handle as the tests of a forward hold it: its `forward` is a recorder that answers when the test says, and the refusal it answers with is what the host's `PortForwardError` looks
// like to a page, which cannot import its class.

export type Forward = NonNullable<PanelHostV1['ports']>['forward'];

/** The panel handle of a host that forwards ports: the recorder, and the handle that holds it beside a Logs recorder. */
export function panelOf() {
  const forward = vi.fn<Forward>();
  const panel: PanelHostV1 = { logs: { open: vi.fn() }, ports: { forward } };
  return { forward, panel };
}

export const session = (): PortForwardSessionV1 => ({ sessionId: 'session-1', localPort: 18080, localHost: '127.0.0.1', stop: vi.fn(() => Promise.resolve()) });

/** What the host's `PortForwardError` looks like to a page, which cannot import its class: an `Error` named for it, with the host's code and words. */
export const refusal = (code: string, message: string): Error => Object.assign(new Error(message), { name: 'PortForwardError', code });

/** What can be pressed in a menu to forward a port: an entry that runs, or an action of a submenu entry's items. */
export type Action = { readonly id: string; readonly label: string; readonly disabled?: boolean | string | undefined; readonly onSelect: () => void };

/** What a menu could run to forward a port, in the order it draws them: the entries that run, and the actions in the groups of a submenu entry. */
export function actionsOf(entries: readonly PageHeaderMenuItem[]): readonly Action[] {
  return entries.flatMap((entry): Action[] => (entry.items === undefined ? [entry] : inside(entry.items)));
}

/** The actions of the items of a menu, in the order it draws them, those in a group too. */
export function inside(items: readonly MenuItem[]): Action[] {
  return items.flatMap((item): Action[] => (item.kind === 'group' ? inside(item.items) : item.kind === 'action' ? [item] : []));
}

/** What a person does in the dialog an entry opened, for a free port: Start forward, and close the dialog, after which the header says what the host does. */
export function startForward(dialog: ReactNode): void {
  if (dialog === undefined) {
    return;
  }

  const view = render(createElement(Fragment, null, dialog));
  fireEvent.click(view.getByRole('button', { name: 'Start forward' }));
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  view.unmount();
}
