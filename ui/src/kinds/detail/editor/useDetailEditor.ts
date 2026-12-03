import { ErrorBody, Icon } from '@omniviewdev/kit';
import { createElement, lazy, Suspense, useMemo, useSyncExternalStore } from 'react';

import type { ContextV1, DetailPageViewV1, DetailSource, DetailTab, DetailTabContent } from '../../../contract/v1';
import type { KindObjectView } from '../useKindObject';

import { useResourceDraft } from './draft';
import type { SourceKind } from './source';

export const EDITOR_TAB = { id: 'editor', label: 'Editor', icon: 'code' } as const satisfies DetailTab;

const WorkloadEditor = lazy(() => import('./WorkloadEditor'));
const loading = createElement('div', { role: 'status' }, createElement(Icon, { name: 'loader-circle' }), 'Loading editor');

type EditorSource = Pick<DetailPageViewV1, 'source' | 'unsaved'>;

/** Keep the draft with this visit, even when the editor tab or live record is gone. */
export function useDetailEditor(
  source: DetailSource,
  view: KindObjectView,
  kind: SourceKind,
  { plugin, route }: ContextV1,
  exact: boolean,
): EditorSource {
  const { name = '', namespace = '' } = route.params;
  const identity = useMemo(() => ({ kind: kind.kind, type: kind.type, name, namespace }), [kind.kind, kind.type, name, namespace]);
  const key = JSON.stringify([plugin, route.page, route.connection, namespace, name]);
  const draft = useResourceDraft(key);
  const unsaved = useSyncExternalStore(draft.subscribe, draft.dirty);
  const { state, view: presented } = source;
  if (state.kind === 'denied' || (presented === undefined && !unsaved)) return { source, unsaved };

  // `currentRecord` requires a healthy following acquisition. A retained or snapshot-only
  // record can be inspected, but only the exact admitted representation can start a draft.
  const observed = exact ? view.currentRecord?.record : undefined;
  const target = observed !== undefined && view.currentTarget?.target.representation === observed.representation.id
    ? view.currentTarget : undefined;
  const editor: DetailTabContent = {
    kind: 'custom',
    fill: true,
    content: view.failure?.kind === 'denied'
      ? createElement(ErrorBody, { title: `Access to the ${kind.kind} is denied`, message: state.kind === 'failed' ? state.message : undefined })
      : createElement(Suspense, { fallback: loading }, createElement(WorkloadEditor, {
          key,
          pluginID: plugin,
          identity,
          draft,
          displayed: presented === undefined ? undefined : view.record?.record,
          current: target === undefined ? undefined : observed,
          target,
        })),
  };
  if (presented !== undefined) {
    return { source: { ...source, view: { ...presented, tabs: { ...presented.tabs, editor } } }, unsaved };
  }

  const title = `Live ${kind.kind} unavailable`;
  const message = (state.kind === 'failed' || state.kind === 'not-found' ? state.message : undefined) ?? `The live ${kind.kind} is unavailable.`;
  return {
    source: {
      ...source,
      state: state.kind === 'failed' ? state : { kind: 'failed', message },
      view: { tabs: { overview: { kind: 'custom', content: createElement(ErrorBody, { title, message }) }, editor } },
    },
    unsaved,
  };
}
