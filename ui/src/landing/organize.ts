import { useMenu, type MenuItem } from '@omniviewdev/kit';
import { useLayoutEffect, useState, type RefObject } from 'react';

import type { CustomPageContextV1 } from '../contract/v1';

import { CONNECTIONS_PAGE } from './entry';
import type { Answer } from './hooks';
import { editFolder, moveFolder, type Folder, type Folders } from './organization/folders';
import { collapseConnections, type Way } from './organization/schema';
import type { Organization } from './organization/store';
import type { ViewAsk } from './organization/ViewDialogs';
import { moveView, type Views } from './organization/views';
import { folderParams, viewParams } from './place';

// What the cards of the home page offer for what the person put in order (the mock's `…` menus of a folder's card and of a saved view's row, `menuItems` of k8s-organization-ui.js, and its collapse): open it, change it, move it one place, delete it, and collapse a card,
// which the saved data remembers. There is no drag (the kit has no list that reorders): a move is a menu item, made on the document as the host holds it when it takes the change (`movedPast`). The card is moved in the page, and a node that is moved loses its focus,
// so what the move came to is said in a polite live region and the item's own control gets its focus back: a keyboard user can open the menu again and press it again.

type Kind = 'folder' | 'view';
type Entry = { readonly id: string; readonly name: string };

const NONE: readonly never[] = [];

/** The items that move the item at `at` one place. Both are always there, so that no item of the menu changes place: the one the item cannot make is unavailable and says why (the first has no Move up, the last no Move down). */
function moves<T extends Entry>(list: readonly T[], at: number, run: (way: Way, next: T) => void): readonly MenuItem[] {
  const move = (way: Way, next: T | undefined): MenuItem => ({
    kind: 'action',
    id: way,
    label: way === 'up' ? 'Move up' : 'Move down',
    icon: way === 'up' ? 'arrow-up' : 'arrow-down',
    disabled: next === undefined ? (way === 'up' ? 'Already first' : 'Already last') : undefined,
    onSelect: () => { if (next !== undefined) { run(way, next); } },
  });
  return [{ kind: 'separator', id: 'moves' }, move('up', at > 0 ? list[at - 1] : undefined), move('down', at < list.length - 1 ? list[at + 1] : undefined)];
}

/** `page` is the live region the page draws, a child of the page's own element: the controls of its items are looked for there, since another page of the window may be kept alive and draw the same folders. */
export function useOrganize(page: RefObject<HTMLElement | null>, openPage: CustomPageContextV1['openPage'], organization: Organization | undefined, filing: Folders | undefined, saved: Views | undefined, tell: (answer: Answer) => void) {
  const folders = filing?.folders ?? NONE;
  const views = saved?.views ?? NONE;
  const [asked, setAsked] = useState<{ readonly kind: 'edit' | 'delete'; readonly folder: Folder }>();
  const [naming, setNaming] = useState<ViewAsk>();
  const [said, setSaid] = useState<{ readonly text: string; readonly control: string }>();
  const settle = (change: Promise<string | undefined> | undefined, what: string): void => {
    void change?.then((sentence) => {
      if (sentence !== undefined) {
        tell({ tone: 'error', title: `Couldn't ${what}.`, text: sentence });
      }
    });
  };
  /** Moves an item and says where it came to be, read from the document the operation made, which is the one that was saved (`change` makes it again on what another window saved first): a move that came to nothing says nothing. */
  const move = async <Doc>(kind: Kind, item: Entry, change: (operation: (current: Doc) => Doc | string) => Promise<string | undefined>, operation: (current: Doc) => Doc | string, listed: (doc: Doc) => readonly Entry[]): Promise<void> => {
    const made: { doc?: Doc } = {};
    const sentence = await change((current) => {
      const next = operation(current);
      made.doc = typeof next === 'string' || next === current ? undefined : next;
      return next;
    });
    if (sentence !== undefined) {
      tell({ tone: 'error', title: `Couldn't move ${item.name}.`, text: sentence });
    } else if (made.doc !== undefined) {
      const list = listed(made.doc);
      setSaid({ text: `${item.name} moved to position ${String(list.findIndex((entry) => entry.id === item.id) + 1)} of ${String(list.length)}`, control: `${kind}:${item.id}` });
    }
  };
  // The engines leave the focus on the body when a focused button is moved in the page (`insertBefore`, measured in Chromium and WebKit): the moved item's control gets it back once the page is drawn at the new order.
  useLayoutEffect(() => {
    [...(page.current?.parentElement?.querySelectorAll<HTMLElement>('[data-organize]') ?? [])].find((control) => control.dataset.organize === said?.control)?.focus();
  }, [said, page]);

  const opens = (params: Readonly<Record<string, string>>): readonly MenuItem[] =>
    openPage === undefined ? [] : [{ kind: 'action', id: 'open', label: 'Open', icon: 'arrow-right', onSelect: () => { openPage({ page: CONNECTIONS_PAGE, params }); } }];
  const folderMenu = useMenu((id) => {
    const folder = folders.find((candidate) => candidate.id === id);
    if (filing === undefined || folder === undefined) {
      return undefined;
    }

    return [
      ...opens(folderParams(folder.id)),
      { kind: 'action', id: 'edit', label: 'Edit folder…', icon: 'pencil', onSelect: () => { setAsked({ kind: 'edit', folder }); } },
      ...moves(folders, folders.indexOf(folder), (way, next) => { void move('folder', folder, filing.change, moveFolder(folder.id, way, next.id), (doc) => doc.folders); }),
      { kind: 'separator', id: 'remove-separator' },
      { kind: 'action', id: 'delete', label: 'Delete folder…', icon: 'trash', destructive: true, onSelect: () => { setAsked({ kind: 'delete', folder }); } },
    ];
  });
  const viewMenu = useMenu((id) => {
    const view = views.find((candidate) => candidate.id === id);
    if (saved === undefined || view === undefined) {
      return undefined;
    }

    return [
      ...opens(viewParams(view)),
      { kind: 'action', id: 'rename', label: 'Rename…', icon: 'pencil', onSelect: () => { setNaming({ kind: 'rename', view }); } },
      ...moves(views, views.indexOf(view), (way, next) => { void move('view', view, saved.change, moveView(view.id, way, next.id), (doc) => doc.views); }),
      { kind: 'separator', id: 'remove-separator' },
      { kind: 'action', id: 'delete', label: 'Delete…', icon: 'trash', destructive: true, onSelect: () => { setNaming({ kind: 'delete', view }); } },
    ];
  });

  /** Whether a card is collapsed and how that changes: the saved data keeps it (the Connections card in `organization.v1`, a folder's in its own object). None where the host keeps no saved data: the card keeps its state in the page. */
  const collapse = {
    connections: organization === undefined ? undefined : { collapsed: organization.collapsed, onChange: (collapsed: boolean) => { settle(organization.change(collapseConnections(collapsed)), `${collapsed ? 'collapse' : 'expand'} Connections`); } },
    folder: (folder: Folder) => ({ collapsed: folder.collapsed === true, onChange: (collapsed: boolean) => { settle(filing?.change(editFolder(folder.id, { collapsed: collapsed ? true : null })), `${collapsed ? 'collapse' : 'expand'} ${folder.name}`); } }),
  };

  return { folderMenu, viewMenu, said: said?.text, collapse, asked, stopAsking: () => { setAsked(undefined); }, naming, stopNaming: () => { setNaming(undefined); } };
}
