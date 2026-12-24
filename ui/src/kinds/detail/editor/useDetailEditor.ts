import { CodeEditor, ErrorBody, Icon } from '@omniviewdev/kit';
import type { ContextV1, DetailPageViewV1, DetailSource, DetailTab, DetailTabContent } from '@omniviewdev/runtime/ui/pages/v1';
import type { Value } from '@omniviewdev/runtime/ui/v2';
import { createElement, useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps } from 'react';

import type { KindObjectView } from '../useKindObject';

import { useResourceDraft } from './draft';
import type { KindReadOnly } from './readOnly';
import type { SourceKind } from './source';
import { sameRepresentation, sameResource } from './sourceIdentity';
import type * as EditorBundle from './WorkloadEditor';

export const EDITOR_TAB = { id: 'editor', label: 'Editor', icon: 'code' } as const satisfies DetailTab;

let loaded: typeof EditorBundle | undefined;
let warming = false;

async function loadEditor() {
  // Keep YAML and draft tools out of the plugin's landing and list bundle.
  loaded ??= await import('./WorkloadEditor');
  return loaded;
}

// React.lazy suspends even for an already downloaded module. Read the completed
// import at mount, not when the overview creates the tab's element.
function WorkloadEditor(props: ComponentProps<typeof EditorBundle.default>) {
  const [module, setModule] = useState(loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (module) return;
    let active = true;
    void loadEditor().then(
      (result) => { if (active) setModule(result); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [module]);

  if (module) return createElement(module.default, props);
  if (failed) return createElement(ErrorBody, { title: 'Editor unavailable', message: 'Could not load the editor. Reopen the tab to try again.' });
  return createElement('div', { role: 'status' }, createElement(Icon, { name: 'loader-circle' }), 'Loading editor');
}

type EditorSource = Pick<DetailPageViewV1, 'source' | 'unsaved'>;

/**
 * Holds an editor to the read-only policy and to what the cluster lets the person update. A workload's has none. With `manifest` the YAML is another document than the object, made by it from the record, and no draft of it is
 * ever started.
 */
export type WriteGuard = { readonly kindRule: KindReadOnly | undefined; readonly manifest?: ((body: Value) => Value) | undefined };

/** The source hook of a guarded editor. It is made once for a page. */
export function guardedEditor(kindRule: KindReadOnly | undefined, manifest?: WriteGuard['manifest']): typeof useDetailEditor {
  const guard: WriteGuard = { kindRule, manifest };
  return function useGuardedEditor(source, view, kind, context, selectedConnection, exact) {
    return useDetailEditor(source, view, kind, context, selectedConnection, exact, guard);
  };
}

/** Keep the draft with this visit, even when the editor tab or live record is gone. */
export function useDetailEditor(
  source: DetailSource,
  view: KindObjectView,
  kind: SourceKind & { readonly namespaced: boolean },
  { plugin, route }: ContextV1,
  selectedConnection: string | undefined,
  exact: boolean,
  guard?: WriteGuard,
): EditorSource {
  const { name = '', namespace = '' } = route.params;
  const identity = useMemo(
    () => ({ kind: kind.kind, type: kind.type, name, namespace: kind.namespaced ? namespace : undefined }),
    [kind.kind, kind.type, kind.namespaced, name, namespace],
  );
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
  const canWarm = readable !== undefined && !lostAccess && !draftInAnotherConnection;
  useEffect(() => {
    // The host supplies the kit. Older hosts expose the editor without preloading.
    const editor: typeof CodeEditor & { preload?: () => Promise<void> } = CodeEditor;
    const preload = editor?.preload?.bind(editor);
    if (!canWarm || warming || !preload) return;
    const warm = () => {
      if (warming || document.visibilityState !== 'visible') return;
      warming = true;
      // A failed speculative load must not prevent a later attempt.
      void Promise.all([preload(), loadEditor()]).catch(() => { warming = false; });
    };
    if (typeof requestIdleCallback === 'function') {
      const idle = requestIdleCallback(warm);
      return () => cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(warm, 500);
    return () => window.clearTimeout(timer);
  }, [canWarm]);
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
      : createElement(WorkloadEditor, {
          key: selectedConnection === route.connection ? key : JSON.stringify([key, selectedConnection]),
          pluginID: plugin,
          identity,
          draft,
          displayed: readable,
          current: target === undefined ? undefined : observed,
          target,
          guard,
          route: view.readableRecord?.route,
        }),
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
