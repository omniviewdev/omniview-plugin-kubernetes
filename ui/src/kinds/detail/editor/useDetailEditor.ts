import { ErrorBody, Icon } from '@omniviewdev/kit';
import { createElement, lazy, Suspense, useMemo, useState, useSyncExternalStore } from 'react';

import type { ContextV1, DetailPageViewV1, DetailSource, DetailTab, DetailTabContent } from '../../../contract/v1';
import type { KindObjectView } from '../useKindObject';

import { useResourceDraft } from './draft';
import type { SourceIdentity } from './source';
import { sameRepresentation, sameResource } from './sourceIdentity';
import { hasProtectedAnnotations } from './sourceProjection';

export const EDITOR_TAB = { id: 'editor', label: 'Editor', icon: 'code' } as const satisfies DetailTab;

const ManifestEditor = lazy(() => import('./ManifestEditor'));
const loading = createElement('div', { role: 'status' }, createElement(Icon, { name: 'loader-circle' }), 'Loading editor');

type EditorSource = Pick<DetailPageViewV1, 'source' | 'unsaved' | 'resourceChangeSource'>;
type EditorObservation = Pick<KindObjectView, 'state' | 'failure' | 'readableRecord' | 'currentRecord' | 'currentTarget' | 'canPreviewApply'>;

/** Keep the draft with this visit, even when the editor tab or live record is gone. */
export function useDetailEditor(
  source: DetailSource,
  view: EditorObservation,
  { kind, type, name, namespace }: SourceIdentity,
  { plugin, route, reviewResourceChange, inlineResourceEditor }: Pick<ContextV1, 'plugin' | 'route' | 'reviewResourceChange' | 'inlineResourceEditor'>,
  selectedConnection: string | undefined,
  exact: boolean,
): EditorSource {
  const identity = useMemo(() => ({ kind, type, name, namespace }), [kind, type, name, namespace]);
  const key = JSON.stringify([plugin, route.page, route.connection, type, namespace, name]);
  const draft = useResourceDraft(key);
  const unsaved = useSyncExternalStore(draft.subscribe, draft.dirty);
  const { state, view: presented } = source;
  const access = view.failure?.kind ?? view.state.kind;
  const lostAccess = access === 'denied' || access === 'needs-sign-in';
  const ownsDraft = unsaved && selectedConnection === route.connection;
  const draftInAnotherConnection = unsaved && !ownsDraft;
  // Retained publications can be replayed without any local denial history.
  const readable = lostAccess ? undefined : view.readableRecord;
  const [privateVisit, setPrivateVisit] = useState<string>();
  const opening = ownsDraft ? draft.read()?.baseline : undefined;
  const projectionChanged = opening !== undefined && readable !== undefined &&
    (opening.reference.address.authority !== readable.record.reference.address.authority ||
      !sameRepresentation(opening, readable.record) || readable.record.coverage.kind !== 'complete' ||
      readable.record.coverage.paths.length !== 0 || hasProtectedAnnotations(readable.record.body));
  const recovered = privateVisit === key && exact && opening !== undefined && readable !== undefined &&
    !projectionChanged && sameResource(opening, readable.record);
  const privateDraft = (ownsDraft && (lostAccess || state.kind === 'not-found' || projectionChanged)) ||
    (privateVisit === key && !recovered);
  const nextPrivateVisit = privateDraft ? key : undefined;
  if (nextPrivateVisit !== privateVisit) setPrivateVisit(nextPrivateVisit);
  if (state.kind !== 'ready' && (state.kind !== 'failed' || presented === undefined)) {
    return { source, unsaved };
  }

  // A readable snapshot may be inspected; only a healthy following acquisition
  // of its exact admitted representation can start a draft.
  const target = view.currentTarget;
  const observed = exact && readable !== undefined && readable === view.currentRecord &&
    target?.target.representation === readable.record.representation.id ? readable : undefined;
  const eligible = view.canPreviewApply && observed !== undefined && !hasProtectedAnnotations(observed.record.body);
  const review = !inlineResourceEditor && eligible ? reviewResourceChange : undefined;
  const failureMessage = state.kind === 'failed' ? state.message : undefined;
  const unavailable = access === 'denied' ? { title: `Access to the ${kind} is denied`, message: failureMessage } :
    access === 'needs-sign-in' ? { title: `Sign in to open the ${kind} editor`, message: failureMessage } :
    draftInAnotherConnection ? { title: 'Local draft unavailable', message: 'This draft belongs to the original connection.' } :
    privateDraft ? { title: 'Local draft unavailable', message: `The draft stays hidden until the original ${kind} can be read.` } :
    readable === undefined ? { title: 'Manifest unavailable', message: `The editor stays hidden until this ${kind} can be read.` } : undefined;
  const content = unavailable !== undefined
    ? createElement(ErrorBody, unavailable)
    : createElement(Suspense, { fallback: loading }, createElement(ManifestEditor, {
        key: selectedConnection === route.connection ? key : JSON.stringify([key, selectedConnection]),
        pluginID: plugin,
        identity,
        draft,
        displayed: readable?.record,
        current: observed,
        target: observed === undefined ? undefined : target,
        reviewResourceChange: review,
      }));
  const inline = inlineResourceEditor === true && eligible && unavailable === undefined && !unsaved;
  const editor: DetailTabContent = inline
    ? { kind: 'manifest-editor', content }
    : { kind: 'custom', fill: true, content };
  return {
    source: { ...source, view: { ...presented, tabs: { ...presented?.tabs, editor } } },
    unsaved,
    resourceChangeSource: unavailable === undefined && (inline || review !== undefined) ? observed : undefined,
  };
}
