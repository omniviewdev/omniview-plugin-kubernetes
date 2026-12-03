import { ErrorBody, Icon } from '@omniviewdev/kit';
import { createElement, lazy, Suspense, useMemo, useState, useSyncExternalStore } from 'react';

import type { ContextV1, DetailPageViewV1, DetailSource, DetailTab, DetailTabContent } from '../../../contract/v1';
import type { KindObjectView } from '../useKindObject';

import { useResourceDraft } from './draft';
import type { SourceKind } from './source';
import { sameRepresentation, sameResource } from './sourceIdentity';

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
  const access = view.failure?.kind ?? view.state.kind;
  const lostAccess = access === 'denied' || access === 'needs-sign-in';
  const [privateVisit, setPrivateVisit] = useState<string>();
  const readable = privateVisit === key && exact && state.kind === 'ready' ? view.readableRecord?.record : undefined;
  const opening = readable === undefined ? undefined : draft.read()?.baseline;
  const recovered = readable !== undefined && opening !== undefined && sameResource(opening, readable) &&
    sameRepresentation(opening, readable) && readable.coverage.kind === 'complete' && readable.coverage.paths.length === 0;
  // A denial or deletion hides the draft, not just the live view. Reconnecting can
  // replay retained data; only a fresh complete read of the opening object can show it again.
  const privateDraft = unsaved && (lostAccess || state.kind === 'not-found' || (privateVisit === key && !recovered));
  const nextPrivateVisit = privateDraft ? key : undefined;
  if (nextPrivateVisit !== privateVisit) setPrivateVisit(nextPrivateVisit);
  if (state.kind === 'denied' || state.kind === 'not-found' || (presented === undefined && (!unsaved || privateDraft))) {
    return { source, unsaved };
  }

  // `currentRecord` requires a healthy following acquisition. A retained or snapshot-only
  // record can be inspected, but only the exact admitted representation can start a draft.
  const observed = exact ? view.currentRecord : undefined;
  const target = observed !== undefined && view.currentTarget?.target.representation === observed.record.representation.id
    ? view.currentTarget : undefined;
  const failureMessage = state.kind === 'failed' ? state.message : undefined;
  const unavailable = access === 'denied' ? { title: `Access to the ${kind.kind} is denied`, message: failureMessage } :
    access === 'needs-sign-in' ? { title: `Sign in to open the ${kind.kind} editor`, message: failureMessage } :
    privateDraft ? { title: 'Local draft unavailable', message: `The draft stays hidden until the original ${kind.kind} can be read.` } : undefined;
  const editor: DetailTabContent = {
    kind: 'custom',
    fill: true,
    content: unavailable !== undefined
      ? createElement(ErrorBody, unavailable)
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
  const message = failureMessage ?? `The live ${kind.kind} is unavailable.`;
  return {
    source: {
      ...source,
      state: state.kind === 'failed' ? state : { kind: 'failed', message },
      view: { tabs: { overview: { kind: 'custom', content: createElement(ErrorBody, { title, message }) }, editor } },
    },
    unsaved,
  };
}
