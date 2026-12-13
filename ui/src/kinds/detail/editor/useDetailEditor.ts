import { ErrorBody, Icon } from '@omniviewdev/kit';
import type { ContextV1, DetailPageViewV1, DetailSource, DetailTab, DetailTabContent } from '@omniviewdev/runtime/ui/pages/v1';
import { createElement, lazy, Suspense, useMemo, useState, useSyncExternalStore } from 'react';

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
  selectedConnection: string | undefined,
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
  const ownsDraft = unsaved && selectedConnection === route.connection;
  const draftInAnotherConnection = unsaved && !ownsDraft;
  // A retained row can be replayed in a new visit without any local denial history.
  // Only the current readable publication may supply the displayed manifest.
  const readable = view.readableRecord?.record;
  const [privateVisit, setPrivateVisit] = useState<string>();
  const opening = privateVisit === key && readable !== undefined && ownsDraft && exact ? draft.read()?.baseline : undefined;
  const recovered = readable !== undefined && opening !== undefined && sameResource(opening, readable) &&
    sameRepresentation(opening, readable) && readable.coverage.kind === 'complete' && readable.coverage.paths.length === 0;
  const privateDraft = unsaved && ((ownsDraft && (lostAccess || state.kind === 'not-found')) ||
    (privateVisit === key && !recovered));
  const nextPrivateVisit = privateDraft ? key : undefined;
  if (nextPrivateVisit !== privateVisit) setPrivateVisit(nextPrivateVisit);
  if (state.kind === 'denied' || state.kind === 'not-found' ||
    (presented === undefined && (!ownsDraft || privateDraft))) {
    return { source, unsaved };
  }

  // A readable snapshot may be inspected; only a healthy following acquisition
  // of its exact admitted representation can start a draft.
  const observed = exact && readable !== undefined ? view.currentRecord : undefined;
  const target = observed !== undefined && view.currentTarget?.target.representation === observed.record.representation.id
    ? view.currentTarget : undefined;
  const failureMessage = state.kind === 'failed' ? state.message : undefined;
  const unavailable = access === 'denied' ? { title: `Access to the ${kind.kind} is denied`, message: failureMessage } :
    access === 'needs-sign-in' ? { title: `Sign in to open the ${kind.kind} editor`, message: failureMessage } :
    draftInAnotherConnection ? { title: 'Local draft unavailable', message: 'This draft belongs to the original connection.' } :
    privateDraft ? { title: 'Local draft unavailable', message: `The draft stays hidden until the original ${kind.kind} can be read.` } :
    !ownsDraft && readable === undefined ? { title: 'Manifest unavailable', message: `The editor stays hidden until this ${kind.kind} can be read.` } : undefined;
  const editor: DetailTabContent = {
    kind: 'custom',
    fill: true,
    content: unavailable !== undefined
      ? createElement(ErrorBody, unavailable)
      : createElement(Suspense, { fallback: loading }, createElement(WorkloadEditor, {
          key: selectedConnection === route.connection ? key : JSON.stringify([key, selectedConnection]),
          pluginID: plugin,
          identity,
          draft,
          displayed: readable,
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
