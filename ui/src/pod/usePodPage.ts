import { compactAge, useAge } from '@omniviewdev/kit';
import type { ContextV1, DetailPageViewV1, DetailSource, DetailState } from '@omniviewdev/runtime/ui/pages/v1';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo } from 'react';

import { connectionFace, namespacesFace, useChosenConnection } from '../connection';
import { eventsTab } from '../events/tab';
import { useCapabilities } from '../extensions/capabilities';
import { locateObject } from '../extensions/object';
import { podPlacement } from '../extensions/pod';
import { usePageGraph } from '../history/pageGraph';
import { useHistoryTabs } from '../history/useHistoryTabs';
import { detailTarget } from '../kinds';
import { DELETION_IN_PROGRESS, deletionInProgress, detailDeleteCommand } from '../kinds/delete';
import { useDetailEditor } from '../kinds/detail/editor/useDetailEditor';
import { deletedTitle } from '../kinds/detail/text';
import { objectTabContent, unfollowedOperation } from '../kinds/detail/view';
import { podDefinition } from '../kinds/pods/definition';
import type { KindFailureKind } from '../kinds/state';
import { problemSection } from '../kinds/detail/problemSection';
import { podReferences, podUnbounded } from '../metrics/bounds';
import { usePodHistory, useUsageNow } from '../metrics/usage';
import type { PodSubject } from '../podspec/subject';
import { containersTab } from '../podspec/tab/view';
import { podPermissionsTab } from '../rbac/workloadTab';
import { releaseFact } from '../related/release';
import { usePodRelease } from '../related/usePodRelease';

import { usePod, type PodView } from './data/usePod';
import { useDebugContainer } from './debug/useDebugContainer';
import { usePodForward } from './forward/command';
import { podLogsCommand } from './logs/command';
import { useCrashWords } from './logs/lastLines';
import { useMakingProblem } from './overview/making';
import { coveredChecks } from './overview/problems';
import { useProbeWords } from './overview/probes';
import { usePodProblems } from './overview/usePodProblems';
import { podOverview } from './overview/model';
import { podView } from './overview/view';
import { usePodShell } from './terminal/command';

// The Pod page's one data hook (the contribution contract's `usePage` of a detail page): which connection it reads, the Pod and the state it is in, and the scope it sits in.
// The host calls it inside the page's own error boundary with the route's parameters (`namespace` and `name`: the identity the definition names) and draws what it returns:
// the lane's faces, and the object's source. The page never reads a data layer itself: the providers the hooks read are the host's (the QueryClient, the theme above the page).

/**
 * What the page says of each failure. The runtime's own words are used for a server that does not answer (they name it and say since when, as the list does) and for a failure the data
 * layer could not classify (`failed`): for the others they are the host's fixed sentence (a denial and a sign-in always get the same generic text), so the page says the cause itself.
 */
const SENTENCE: Readonly<Record<KindFailureKind | 'not-found', string>> = {
  'needs-sign-in': 'The connection needs you to sign in.',
  denied: 'You do not have access to read this Pod.',
  unreachable: 'The cluster did not answer.',
  unsupported: 'This cluster does not serve Pods.',
  failed: 'The Pod could not be read.',
  'not-found': 'This connection no longer exists.',
};

function failed(kind: KindFailureKind | 'not-found', message: string | undefined, view: PodView): DetailState {
  const said = (kind === 'failed' || kind === 'unreachable') && message !== undefined && message !== '' ? message : SENTENCE[kind];
  // Where asking again cannot help (a cluster that serves no Pods, a connection that is gone) a Retry would be a button that does nothing.
  if (kind === 'unsupported' || kind === 'not-found') {
    return { kind: 'failed', message: said };
  }

  return {
    kind: 'failed',
    message: said,
    retry: () => {
      void view.retry();
    },
  };
}

/** The state of the page: the Pods data layer's own words for the connection and the read, in the detail page's. */
export function detailState(view: PodView, namespace: string, name: string): DetailState {
  const { state, failure } = view;
  switch (state.kind) {
    // The page starts a connection it finds stopped (a dev shortcut that 1a.7 removes), so a stopped one is a wait.
    case 'connecting':
    case 'disconnected':
    case 'loading':
      return { kind: 'loading' };
    case 'empty':
      // The namespace was read whole and the Pod is not in it. When the page had the Pod, its source has said it is gone: it was deleted while the page was open, and the title says so (the mock's "<name> was deleted" over
      // "It no longer exists in <where>."). Otherwise it never was there for this page: no title, so the page's own, "<name> was not found", stands over the message.
      return view.deleted
        ? { kind: 'not-found', title: deletedTitle(name), message: `It no longer exists in namespace ${namespace}.` }
        : { kind: 'not-found', message: `Pod ${name} doesn't exist in namespace ${namespace}. It may have been deleted.` };
    case 'loaded':
      // A failure that came after the Pod is kept beside it: the page keeps showing it and says so in the header.
      return failure === undefined ? { kind: 'ready' } : failed(failure.kind, failure.message, view);
    case 'denied':
      return { kind: 'denied', message: SENTENCE.denied };
    case 'unsupported':
      return failed('unsupported', undefined, view);
    case 'needs-sign-in':
    case 'unreachable':
    case 'not-found':
    case 'failed':
      return failed(state.kind, state.message, view);
  }
}

// Only the foreground page starts a stopped connection. Logs and port forwards keep their existing panel commands.
// The separate native Shell command needs a healthy, attested record at the explicit page location.
export function usePodPage(context: ContextV1): DetailPageViewV1 {
  const { plugin, route, panel, deleteResources } = context;
  const namespace = route.params.namespace ?? '';
  const name = route.params.name ?? '';
  const connection = useChosenConnection(plugin, route.connection);
  const view = usePod({ pluginID: plugin, connectionID: connection.chosen?.id, namespace, name });
  const { pod, record, state, connect } = view;
  const forward = usePodForward({ plugin, panel, record, pod, name });
  // What is wrong, from the Pod's own status. A Pod of which no container runs has nothing to measure.
  const found = usePodProblems(pod);
  const wrong = useMemo(() => (record === undefined || found === undefined ? [] : [{ record, found }]), [record, found]);
  const [logged] = useCrashWords(plugin, wrong);
  const words = useProbeWords(plugin, record, found, logged);
  const usageNow = useUsageNow(plugin, record, podReferences, podUnbounded, found?.idle !== true);
  const usageHistory = usePodHistory(plugin, record);
  const making = useMakingProblem(plugin, record, found?.making);
  useEffect(() => {
    if (state.kind === 'disconnected') {
      void connect();
    }
  }, [state.kind, connect]);

  // The identity a route names is two parameters: without them there is no Pod to read, and none to find.
  const named = namespace !== '' && name !== '' &&
    (route.connection === undefined || connection.pending || connection.chosen !== undefined);
  const age = useAge(pod?.metadata.creationTimestamp, compactAge);
  let status: DetailState = named ? detailState(view, namespace, name) : { kind: 'not-found' };
  if (connection.unchosen !== undefined) {
    status = { kind: 'not-found', title: connection.unchosen, message: 'Nothing was read.' };
  }

  // The Pod's address key while the page shows it: the key of its visual in the window's store, and the base of its containers' keys.
  const addressKey = status.kind === 'ready' ? record?.addressKey : undefined;
  const visual = addressKey === undefined ? undefined : resourceVisualKey(addressKey);
  const overview = useMemo(() => (pod === undefined ? undefined : podOverview(pod, addressKey)), [pod, addressKey]);
  const selected = connection.chosen?.id;
  const { currentRecord } = view;
  const readableRoute = status.kind === 'ready' && route.page === podDefinition.detail.page && !Object.hasOwn(route.params, 'connection');
  const actionable = readableRoute && !view.refreshing;
  const current = actionable && route.connection === selected;
  const terminating = deletionInProgress(record);
  const exactResource = actionable && connection.chosen !== undefined;
  const deleteTarget = exactResource ? view.deleteTarget : undefined;
  const remove = detailDeleteCommand(deleteResources, deleteTarget, terminating);
  const shellObject = useMemo(
    () =>
      current && plugin === 'kubernetes'
        ? locateObject(
            currentRecord,
            route.connection,
            namespace,
            name,
            podDefinition.type,
            podDefinition.kind,
          )
        : undefined,
    [current, plugin, route.connection, currentRecord, namespace, name],
  );
  const shell = usePodShell(panel?.terminal, shellObject);
  const debug = useDebugContainer({ plugin, terminal: panel?.terminal, record: shellObject?.record });
  // What the Pod's connection serves is read only for a Pod that is on screen and read; not known (or not yet) is no fact, so a contributor's condition on it never matches.
  const capabilities = useCapabilities(plugin, selected, status.kind === 'ready');
  // The three Pod points are placed for the located, current Pod and for no other state of the page: not while it loads, refreshes, has failed, shows a retained Pod or another route's. The page's scope key is the Pod's uid.
  const placement = useMemo(
    () => (shellObject === undefined ? undefined : podPlacement(shellObject, capabilities)),
    [shellObject, capabilities],
  );
  const logs =
    pod === undefined || record === undefined
      ? undefined
      : podLogsCommand({
          plugin,
          panel,
          record,
          pod,
          namespace,
          name,
          scope: connection.named ?? '',
          route,
        });
  // The way to mend the first crash: the log of the container that stopped.
  const logsOf = found?.crashed === undefined ? undefined : logs?.container(found.crashed);
  // The Containers tab: the Pod as the subject of the tab, and the page's own commands asked for one container or one port. The element holds nothing until the host shows the tab.
  const subject = useMemo((): PodSubject | undefined => (pod === undefined ? undefined : { mode: 'pod', pod, addressKey }), [pod, addressKey]);
  const containers =
    subject === undefined || logs === undefined
      ? undefined
      : containersTab({
          subject,
          resolve: detailTarget,
          page: { plugin, connection: selected, kind: podDefinition.kind, namespace, name },
          actions: { logs: logs.container, shell: shell.container, debug: debug.container, forward: forward.port },
        });
  const graph = usePageGraph(context, record?.route.connection ?? context.route.connection);
  const release = usePodRelease(graph, record?.record.reference);
  // The Pod is on screen while it is read, and after a failure that came once it was: a failure does not take away what was shown.
  const presented =
    overview !== undefined &&
    pod !== undefined &&
    record !== undefined &&
    logs !== undefined &&
    (status.kind === 'ready' || status.kind === 'failed')
      ? podView(overview, {
          age,
          logs,
          forward,
          shell,
          debug,
          remove,
          objectOperation: terminating ? DELETION_IN_PROGRESS : unfollowedOperation(view, podDefinition.nouns.other, namespace),
          visual,
          resolve: detailTarget,
          release: releaseFact(release, pod.metadata.labels),
          usage: [...usageNow, ...usageHistory],
          problem: problemSection(
            making === undefined ? words ?? [] : [making],
            { of: 'Container', figure: 'Last exit' },
            logsOf === undefined || logsOf.disabledReason !== undefined ? undefined : { label: 'Logs', onSelect: logsOf.onSelect },
            coveredChecks(found, making),
          ),
          ...(containers === undefined ? {} : { containers }),
          ...(placement === undefined ? {} : { placement }),
          secondaryTabs: {
            ...objectTabContent(podPermissionsTab, plugin, view, readableRoute, connection.chosen !== undefined),
            ...objectTabContent(eventsTab, plugin, view, readableRoute, connection.chosen !== undefined),
          },
        })
      : undefined;
  const source: DetailSource = {
    state: status,
    view: presented,
    refreshing: view.refreshing,
    refresh: view.refresh,
  };
  const edited = useDetailEditor(source, view, podDefinition, context, selected, current && connection.chosen !== undefined);
  // The history's tabs, where the window has a history of this connection and the host records Pods: the view's `extraTabs`.
  const withHistory = useHistoryTabs(edited.source, { graph, reference: record?.record.reference, name, kind: podDefinition.kind });
  const displayedDeleteTarget = presented === undefined ? undefined : deleteTarget;

  // The lane is declared from the first render, whatever is not known yet (`connectionFace`): the host reserves it while a plugin loads, and a page that gains it later moves.
  return {
    scope: [connectionFace(connection), namespacesFace(namespace === '' ? 'Unknown' : namespace)],
    ...edited,
    source: withHistory,
    resourceReference: presented === undefined ? undefined : record?.record.reference,
    record: exactResource && presented !== undefined ? view.displayedRecord : undefined,
    deleteTarget: displayedDeleteTarget,
    deleteGeneration: displayedDeleteTarget === undefined ? undefined : view.deleteGeneration,
  };
}
