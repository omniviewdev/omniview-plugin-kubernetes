import type { PaneContextV1, SidebarPaneHeaderV1, SidebarPaneV1, TreeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, useMemo } from 'react';

import { tellFolders, useAnswer, useKnown, useReturns } from './ask';
import { foldersIn, KUSTOMIZE_PAGE } from './facts';
import { verdictOf } from './says';

const nowhere = {}, header: SidebarPaneHeaderV1 = { actions: [{ id: 'folders', label: 'Folders', icon: 'folder', page: KUSTOMIZE_PAGE }] };
/** The folders that the person added. Only an open pane asks for them, and only beside a page that is read in no connection: beside any other the host refuses the question. There stand the ones that were read last. */
function useTree({ plugin, route: { page, connection } }: PaneContextV1): TreeV1 {
  const asks = connection === undefined, { value, fault, from } = useAnswer(plugin, 'kustomize.folders', nowhere, foldersIn, `${useReturns()} ${page}`, { paused: !asks }), folders = useKnown();
  useEffect(() => { if (value) tellFolders(value, from); }, [value, from]);
  const failed = fault !== undefined && page === KUSTOMIZE_PAGE, waits = asks && fault === undefined;
  return useMemo((): TreeV1 => folders ? { state: 'ready', nodes: folders.length ? folders.map(({ id, name, problem }) => ({ id, label: name, icon: 'folder', page: KUSTOMIZE_PAGE, params: { folder: id }, status: problem ? { role: verdictOf(problem).role, label: verdictOf(problem).word } : undefined })) : [{ id: 'none', label: 'Add folder…', icon: 'folder-plus', page: KUSTOMIZE_PAGE }] }
    : failed ? { state: 'unavailable', reason: 'failed' } : waits ? { state: 'loading' } : unread, [folders, failed, waits]);
}
const unread: TreeV1 = { state: 'ready', nodes: [{ id: 'folders', label: 'Folders', icon: 'folder', page: KUSTOMIZE_PAGE }] };
export const kustomizePane: SidebarPaneV1 = { id: 'kustomize', title: 'Kustomize', icon: 'layers', collapsed: true, useTree, useHeader: () => header };
