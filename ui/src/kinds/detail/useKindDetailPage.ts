import { compactAge, useAge, type LinkTarget } from '@omniviewdev/kit';
import type { ContextV1, DetailPageViewV1, DetailSource, DetailState, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v2';
import { createElement, Fragment, useEffect, useMemo } from 'react';

import { connectionFace, namespacesFace, useChosenConnection } from '../../connection';
import { eventsTab, workloadEventsTab } from '../../events/tab';
import { useCapabilities } from '../../extensions/capabilities';
import type { ObjectPlacement } from '../../extensions/details';
import { locateObject } from '../../extensions/object';
import { usePageGraph } from '../../history/pageGraph';
import { useHistoryTabs } from '../../history/useHistoryTabs';
import type { TemplateSubject } from '../../podspec/subject';
import { containersTab } from '../../podspec/tab/view';
import { usedByPlan } from '../../related/plan';
import { useRelatedSections } from '../../related/useRelatedSections';
import type { KindDetail, KindSections, KindSessions, KindRow, KindDefinition } from '../definition';
import { DELETION_IN_PROGRESS, deletionInProgress, detailDeleteCommand } from '../delete';
import type { KindFailureKind } from '../state';
import type { KindStatus } from '../status';

import type { useDetailEditor } from './editor/useDetailEditor';
import type { KindOverview, ObjectRef } from './overview';
import { deletedTitle } from './text';
import { useKindObject, type KindObjectView } from './useKindObject';
import { useRefreshes } from './useRefreshes';
import { detailView, objectTabContent, unfollowedOperation } from './view';

// The page of one object's data hook, for every kind (the contribution contract's `usePage` of a detail page): which connection it reads, the object and the state it is in, and the scope it sits in. The
// host calls it inside the page's own error boundary with the route's parameters (the identity the kind's definition names) and draws what it returns: the lane's faces, and the object's source. It is the
// Pod page's hook (`pod/usePodPage.ts`) generalised, and it knows no kind: what differs between kinds is the definition's `detail`.

/** A kind that has a generic page: its definition has an overview. */
export type DetailedKind<TRow extends KindRow = KindRow> = KindDefinition<TRow> & { readonly detail: KindDetail & { readonly overview: NonNullable<KindDetail['overview']> } };

/** Whether the kind has a page of one object that the generic page draws. */
export const hasOverview = <TRow extends KindRow>(kind: KindDefinition<TRow>): kind is DetailedKind<TRow> => kind.detail?.overview !== undefined;

const NO_SESSIONS: KindSessions = {};
const NO_SECTIONS: KindSections = { sections: [] };

/** Keep the same session hook throughout the life of a page. */
const noSessions = (): KindSessions => NO_SESSIONS;
const noSections = (): KindSections => NO_SECTIONS;

// The factory chooses one source hook for the life of the page, like it does for sessions.
const usePlainSource = (source: DetailSource): Pick<DetailPageViewV1, 'source'> => ({ source });

/** What the page says an object is: its kind and its plural, its name, and where it lives (`namespace` is undefined for a kind that lives in no namespace). */
export type ObjectWords = {
  readonly kind: string;
  readonly plural: string;
  readonly name: string;
  readonly namespace: string | undefined;
};

/**
 * What the page says of each failure. The runtime's own words are used for a server that does not answer (they name it and say since when, as the list does) and for a failure the data layer could not classify
 * (`failed`): for the others they are the host's fixed sentence (a denial and a sign-in always get the same generic text), so the page says the cause itself. A refusal is never said in the runtime's words: the plugin's own sentence
 * names what the user may not read (decision on the lists, Q2), and asking again cannot change it, so it has no Retry.
 */
function sentence(kind: Exclude<KindFailureKind | 'not-found', 'denied'>, { kind: noun, plural }: ObjectWords): string {
  switch (kind) {
    case 'needs-sign-in': return 'The connection needs you to sign in.';
    case 'unreachable': return 'The cluster did not answer.';
    case 'unsupported': return `This cluster does not serve ${plural}.`;
    case 'failed': return `The ${noun} could not be read.`;
    case 'not-found': return 'This connection no longer exists.';
  }
}

const whereOf = ({ namespace }: ObjectWords): string => (namespace === undefined ? 'this cluster' : `namespace ${namespace}`);

function failed(kind: KindFailureKind | 'not-found', message: string | undefined, view: KindObjectView, words: ObjectWords): DetailState {
  const traceId = view.state.kind === 'loaded' ? view.failure?.traceId : view.state.traceId;
  const trace = traceId ? { traceId } : undefined;
  if (kind === 'denied') {
    return { kind: 'failed', message: `You do not have permission to read ${words.kind} ${words.name} in ${whereOf(words)}.`, ...trace };
  }

  const said = (kind === 'failed' || kind === 'unreachable' || traceId !== undefined) && message ? message : sentence(kind, words);
  // Where asking again cannot help (a cluster that serves no such kind, a connection that is gone) a Retry would be a button that does nothing.
  if (kind === 'unsupported' || kind === 'not-found') {
    return { kind: 'failed', message: said, ...trace };
  }

  return {
    kind: 'failed',
    message: said,
    ...trace,
    retry: () => {
      void view.retry();
    },
  };
}

/** The state of the page: the data layer's own words for the connection and the read, in the detail page's. */
export function detailState(view: KindObjectView, words: ObjectWords): DetailState {
  const { state, failure } = view;
  switch (state.kind) {
    // The page starts a connection it finds stopped (a dev shortcut that 1a.7 removes), so a stopped one is a wait.
    case 'connecting':
    case 'disconnected':
    case 'loading':
      return { kind: 'loading' };
    case 'empty':
      // The object's snapshot was read whole and it is not in it. When the page had the object, its source has said it is gone: it was deleted while the page was open, and the title says so (the mock's "<name> was deleted"
      // over "It no longer exists in <where>."). Otherwise it never was there for this page: no title, so the page's own, "<name> was not found", stands over the message.
      return view.deleted
        ? { kind: 'not-found', title: deletedTitle(words.name), message: `It no longer exists in ${whereOf(words)}.` }
        : { kind: 'not-found', message: `${words.kind} ${words.name} doesn't exist in ${whereOf(words)}. It may have been deleted.` };
    case 'loaded':
      // A failure that came after the object is kept beside it: the page keeps showing it and says so in the header.
      return failure === undefined ? { kind: 'ready' } : failed(failure.kind, failure.message, view, words);
    case 'denied':
      return { kind: 'denied', message: `You do not have permission to read ${words.kind} ${words.name} in ${whereOf(words)}.`, ...(state.traceId && { traceId: state.traceId }) };
    case 'unsupported':
      return failed('unsupported', undefined, view, words);
    case 'needs-sign-in':
    case 'unreachable':
    case 'not-found':
    case 'failed':
      return failed(state.kind, state.message, view, words);
  }
}

/** The view with what the page places for contributors: the cards of the Overview are the Overview tab's own. */
function placedView(view: DetailView, { overviewOutlets, ...placement }: ObjectPlacement): DetailView {
  const overview = view.tabs.overview;
  return overviewOutlets === undefined || overview?.kind !== 'overview'
    ? { ...view, ...placement }
    : { ...view, ...placement, tabs: { ...view.tabs, overview: { ...overview, outlets: overviewOutlets } } };
}

/** The page's own sections and the ones its hook adds: one of an id the page already has is that section read further, and takes its place. */
function withAdded<S extends { readonly id: string }>(own: readonly S[], added: readonly S[]): readonly S[] {
  return [...own.map((section) => added.find(({ id }) => id === section.id) ?? section), ...added.filter(({ id }) => !own.some((section) => section.id === id))];
}

/**
 * The hook of the page of a kind's object. The read chain is `useKindObject`. A connection is never started by a read, so this page starts the one it finds stopped, once: the same development
 * shortcut as the lists and the Pod page, which 1a.7 removes in favour of an explicit Connect (plan D4). `resolve` says where a reference to another object goes (the registry knows the pages of the plugin).
 */
export function useKindDetailPage(
  kind: DetailedKind,
  context: ContextV1,
  resolve: (ref: ObjectRef) => LinkTarget | undefined,
  useSource: typeof useDetailEditor = usePlainSource,
): DetailPageViewV1 {
  const { plugin, route, panel, settings, deleteResources } = context;
  const inNamespace = kind.detail.identity.length === 2;
  const name = route.params.name ?? '';
  const namespace = inNamespace ? (route.params.namespace ?? '') : undefined;
  const connection = useChosenConnection(plugin, route.connection);
  const view = useKindObject(kind, { pluginID: plugin, connectionID: connection.chosen?.id, namespace, name });
  const { record, state, connect } = view;
  useEffect(() => {
    if (state.kind === 'disconnected') {
      void connect();
    }
  }, [state.kind, connect]);

  // The identity a route names is its name, and its namespace for a kind that lives in one: without them there is no object to read, and none to find.
  const named = name !== '' && namespace !== '' &&
    (route.connection === undefined || connection.pending || connection.chosen !== undefined);
  const { overview: overviewOf, podTemplate: podTemplateOf } = kind.detail;
  const { overview, template } = useMemo<{ readonly overview?: KindOverview; readonly template?: TemplateSubject }>(
    () => (record === undefined ? {} : { overview: overviewOf(record, resolve), template: podTemplateOf?.(record) }),
    [overviewOf, podTemplateOf, record, resolve],
  );
  const age = useAge(overview?.createdAt, compactAge);
  // An object that is being deleted says so over the state of its overview, with for how long; the clock that keeps that current turns it into a warning.
  const own = record === undefined ? undefined : (kind.model.row(record) as KindRow & { readonly status?: KindStatus });
  const leaving = own?.leaving;
  const goingFor = useAge(leaving, compactAge);
  const status: DetailState = connection.unchosen !== undefined
    ? { kind: 'not-found', title: connection.unchosen, message: 'Nothing was read.' }
    : named
    ? detailState(view, { kind: kind.kind, plural: kind.nouns.other, name, namespace })
    : { kind: 'not-found' };
  // The key of the object's visual in the window's store, while the page shows the object.
  const visual = status.kind === 'ready' && record !== undefined ? resourceVisualKey(record.addressKey) : undefined;
  const { currentRecord } = view;
  const { page, placeExtensions, primaryTab, secondaryTab } = kind.detail;
  const selected = connection.chosen?.id;
  // The Containers tab of a kind that makes Pods: an element that holds nothing until the host shows the tab, and the number of containers its template lists.
  const containers = useMemo(
    () => (template === undefined ? undefined : containersTab({ subject: template, resolve, page: { plugin, connection: selected, kind: kind.kind, namespace, name } })),
    [template, resolve, plugin, selected, kind.kind, namespace, name],
  );
  const usedBy = usedByPlan(kind.detail.usedBy, record, { kind: kind.kind, namespace });
  // What the object's cluster serves is read only for an object that is on screen and read, and only by a kind that places something of its own or whose Used by card names kinds a cluster may not have; not known (or not yet) is no fact, so a contributor's condition on it never matches.
  const capabilities = useCapabilities(plugin, selected, (placeExtensions !== undefined || usedBy?.byKind === true) && status.kind === 'ready');
  const readableRoute = status.kind === 'ready' && route.page === page && !Object.hasOwn(route.params, 'connection');
  const actionable = readableRoute && !view.refreshing;
  // Sessions and outlets still require the explicit route.
  const current = actionable && route.connection === selected;
  const eligible = placeExtensions && plugin === 'kubernetes' && current;
  const useSessions = kind.detail.useSessions ?? noSessions;
  const sessions = useSessions({
    name,
    panel,
    settings: settings?.connection,
    record: current ? currentRecord : undefined,
    plugin,
    route,
    namespace,
    scope: connection.named ?? '',
  });
  const terminating = deletionInProgress(record);
  const exactResource = actionable && connection.chosen !== undefined &&
    (inNamespace || !Object.hasOwn(route.params, 'namespace'));
  const deleteTarget = exactResource ? view.deleteTarget : undefined;
  const danger = kind.detail.hostDelete ? detailDeleteCommand(deleteResources, deleteTarget, terminating) : undefined;
  const object = eligible
    ? locateObject(currentRecord, route.connection, namespace, name, kind.type, kind.kind)
    : undefined;
  const placement = object && placeExtensions?.(object, capabilities);
  // What the backend says of the object, for a kind that has such sections: read only while the page can name the object's current version, as a tab is.
  const readable = readableRoute && connection.chosen !== undefined && view.readableRecord !== undefined && view.readableTarget !== undefined;
  // The person's Refresh reads the object's collection, and it is heard by the sections whose reads nothing follows, so that they are read again with it.
  const { onRefresh, refresh } = useRefreshes(view.refresh);
  const graph = usePageGraph(context, record?.route.connection ?? route.connection);
  const added = (kind.detail.useSections ?? noSections)({
    graph,
    findings: context.findings,
    pluginID: plugin,
    shown: record,
    record: readable ? view.readableRecord : undefined,
    target: readable ? view.readableTarget : undefined,
    resolve,
    onRefresh,
  });
  const extended = overview !== undefined && added.sections.length > 0 ? { ...overview, sections: withAdded(overview.sections ?? [], added.sections) } : overview;
  const shown = extended === undefined || leaving === undefined
    ? extended
    : { ...extended, state: { word: `Deleting for ${goingFor}`, role: own?.status?.role } };
  // The sheets and dialogs of the page (the command's dialog, the viewer a card opens) are mounted once, in the page's layer.
  const layer = sessions.dialog === undefined && added.layer === undefined ? undefined : createElement(Fragment, null, sessions.dialog, added.layer);
  const ordinary =
    shown !== undefined && (status.kind === 'ready' || status.kind === 'failed')
      ? detailView(shown, {
          kind: kind.kind, namespace, age, resolve, visual, containers,
          commands: danger === undefined ? sessions.commands : { ...sessions.commands, danger },
          layer,
          operation: sessions.operation ?? (terminating ? DELETION_IN_PROGRESS : unfollowedOperation(view, kind.nouns.other, namespace)),
          ownerTabs: primaryTab && objectTabContent(primaryTab, plugin, view, readableRoute, connection.chosen !== undefined),
          secondaryTabs: {
            ...(secondaryTab && objectTabContent(secondaryTab, plugin, view, readableRoute, connection.chosen !== undefined)),
            ...objectTabContent(kind.detail.podTemplate === undefined ? eventsTab : workloadEventsTab, plugin, view, readableRoute, connection.chosen !== undefined),
          },
        })
      : undefined;
  // `readAt` is the host's member of a source (`DetailSource.readAt`); a host that does not know it draws nothing of it.
  const source: DetailSource & { readonly readAt?: number | undefined } = {
    ...(added.readAt === undefined ? {} : { readAt: added.readAt }),
    state: status,
    // The object is on screen while it is read, and after a failure that came once it was: a failure does not take away what was shown.
    view: ordinary && placement ? placedView(ordinary, placement) : ordinary,
    refreshing: view.refreshing,
    refresh,
  };
  const edited = useSource(source, view, kind, context, selected, current && connection.chosen !== undefined);
  // The history's tabs, where the window has a history of this connection and the host records the kind: the view's `extraTabs`.
  const withHistory = useHistoryTabs(edited.source, { graph, reference: record?.record.reference, name, kind: kind.kind });
  // The cards that follow the other objects of the connection (Used by), from the same history, and none where the page has no history or the kind has no such card.
  const withRelated = useRelatedSections(withHistory, { graph, reference: record?.record.reference, usedBy, resolve, catalog: view.catalog, capabilities });
  const displayedDeleteTarget = source.view === undefined ? undefined : deleteTarget;

  // The lane is declared from the first render, whatever is not known yet (`connectionFace`): the host reserves it while a plugin loads, and a page that gains it later moves.
  return {
    scope: [connectionFace(connection), ...(namespace === undefined ? [] : [namespacesFace(namespace === '' ? 'Unknown' : namespace)])],
    ...edited,
    source: withRelated,
    resourceReference: source.view === undefined ? undefined : record?.record.reference,
    record: exactResource && source.view !== undefined ? view.displayedRecord : undefined,
    deleteTarget: displayedDeleteTarget,
    deleteGeneration: displayedDeleteTarget === undefined ? undefined : view.deleteGeneration,
  };
}
