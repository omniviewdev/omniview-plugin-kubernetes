import type { PaneContextV1, SidebarPaneHeaderV1, SidebarPaneV1, TreeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { useAnswer, useReturns } from './ask';
import { foldersIn, KUSTOMIZE_PAGE } from './facts';
import { isOurs, problemWord } from './words';

const nowhere = {}, header: SidebarPaneHeaderV1 = { actions: [{ id: 'folders', label: 'Folders', icon: 'folder', page: KUSTOMIZE_PAGE }] };
/** The folders that the person added. Only an open pane asks for them. */
function useTree({ plugin }: PaneContextV1): TreeV1 {
  const { value: folders, fault } = useAnswer(plugin, 'kustomize.folders', nowhere, foldersIn, useReturns());
  return useMemo((): TreeV1 => folders ? { state: 'ready', nodes: folders.length ? folders.map(({ id, name, problem }) => ({ id, label: name, icon: 'folder', page: KUSTOMIZE_PAGE, params: { folder: id }, status: problem ? { role: isOurs(problem) ? 'attention' : 'error', label: problemWord(problem) } : undefined })) : [{ id: 'none', label: 'Add folder…', icon: 'folder-plus', page: KUSTOMIZE_PAGE }] }
    : fault ? { state: 'unavailable', reason: 'failed' } : { state: 'loading' }, [folders, fault]);
}
export const kustomizePane: SidebarPaneV1 = { id: 'kustomize', title: 'Kustomize', icon: 'layers', collapsed: true, useTree, useHeader: () => header };
