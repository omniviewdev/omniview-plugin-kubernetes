import type { LogFeed } from '@omniviewdev/kit';
import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useSignalEvents, type HostRecord, type SignalEventRow } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';

import { followed } from '../../events/state';
import { podDefinition } from '../../kinds/pods/definition';
import type { PaneAction } from '../../podspec/tab/actions';
import { podDetail } from '../data/object';
import { usePod } from '../data/usePod';
import { containersOf } from '../overview/model';

import { hasRun } from './availability';
import { podLogsCommand } from './command';
import { excerptOf, type ExcerptState } from './excerpt';
import { openPodExcerpt } from './target';

// What one Pod says of itself, for a page that shows why something stopped: the end of the log of one container, and its warnings. It is read through the Pod page's own parts while the caller is mounted: one Pod, one log session and
// one stream of events, and all three end with it. The lines go from the session to the view that draws them. Nothing here keeps, stores or sends them: a log can hold a secret.

export type PodEvidenceOptions = {
  readonly plugin: string; readonly connection: string | undefined; readonly scope: string; readonly panel: PanelHostV1 | undefined;
  readonly namespace: string; readonly name: string;
  /** The Pod that is meant. Another one of its name is not it. */
  readonly uid: string;
  /** Absent: the first container of the Pod. */
  readonly container?: string | undefined;
  /** The log of the container before its restart. While it is ended and did not start again, that is the current one. */
  readonly previous: boolean;
  /** Only the Pod and its warnings are read, and no log. */
  readonly quiet?: boolean | undefined;
  /** Reads each of the three once and follows none of them. */
  readonly once: boolean;
};
export type PodEvidenceRead = {
  readonly state: 'reading' | 'there' | 'gone' | 'denied' | 'failed';
  readonly container?: string | undefined; readonly log?: LogFeed | undefined;
  /** How the reading of the log went. Absent: the container never ran, so it has none. */
  readonly logState?: ExcerptState | undefined;
  /** Since when the container runs. */
  readonly runs?: string | undefined;
  /** The newest first. */
  readonly warnings: readonly SignalEventRow[]; readonly eventsDenied: boolean;
  /** Opens the whole log in the host's Logs tool. */
  readonly openLog?: PaneAction | undefined;
};

const MOST_WARNINGS = 5;
const NONE: readonly SignalEventRow[] = [];

const silent = { now: () => undefined, subscribe: () => () => undefined };

export function usePodEvidence({ plugin, connection, scope, panel, namespace, name, uid, container, previous, once, quiet = false }: PodEvidenceOptions): PodEvidenceRead {
  // What was read once. A Pod without a name is read by nobody, and that ends the reading.
  const [kept, keep] = useState<HostRecord | 'gone'>();
  const view = usePod({ pluginID: plugin, connectionID: connection, namespace, name: once && kept !== undefined ? '' : name });
  const missing = view.deleted || view.state.kind === 'empty';
  if (once && kept === undefined && (view.record !== undefined || missing)) keep(view.record ?? 'gone');

  const record = kept === undefined ? view.record : kept === 'gone' ? undefined : kept;
  const pod = useMemo(() => record === undefined ? undefined : podDetail(record), [record]);
  const gone = kept === 'gone' || (pod === undefined ? kept === undefined && missing : pod.metadata.uid !== uid), there = pod !== undefined && !gone;

  const chosen = container ?? pod?.spec.containers?.[0]?.name;
  const status = pod && (['regular', 'init', 'ephemeral'] as const).flatMap(kind => containersOf(pod, kind)).find(({ spec }) => spec.name === chosen)?.status;
  const speaks = there && !quiet && chosen !== undefined && hasRun(status);
  // Kubernetes keeps the log of a container that just ended as the current one until it starts again, and then the one before is gone.
  const now = status?.state?.terminated, last = previous && !now ? status?.lastState?.terminated : undefined, end = now ?? last;
  // Each end of the container leaves another log behind. No other change of the Pod opens the log anew. What was read right after an end is read again as the previous one: the next start can have come under the first question.
  const wanted = speaks ? JSON.stringify([chosen, last !== undefined, end && (end.finishedAt ?? true)]) : undefined;
  const [subject, setSubject] = useState<{ readonly wanted: string; readonly record: HostRecord; readonly container: string; readonly previous: boolean; readonly ended: boolean }>();
  if (subject?.wanted !== wanted) setSubject(wanted === undefined ? undefined : { wanted, record: record!, container: chosen!, previous: last !== undefined, ended: end !== undefined });
  const session = useMemo(() => subject ? excerptOf(() => openPodExcerpt({ plugin, name, previous: subject.previous, follow: !once && !subject.ended, record: subject.record, container: subject.container }), subject.ended) : silent, [subject, plugin, name, once]);
  const written = useSyncExternalStore(session.subscribe, session.now);
  // The lines that are drawn stay until the next ones are there. An answer without any takes none away.
  const [drawn, draw] = useState<{ readonly feed: LogFeed; readonly container: string }>();
  if (written?.state === 'lines' && drawn?.feed !== written.feed && chosen) draw({ feed: written.feed, container: chosen });
  const log = !speaks ? undefined : written?.state === 'lines' ? written.feed : drawn?.container === chosen ? drawn.feed : undefined;
  const state = written?.state ?? 'opening', refused = state === 'denied' || state === 'failed';

  const [heard, hear] = useState<readonly SignalEventRow[]>();
  const read = useSignalEvents({
    subject: record ? { pluginId: plugin, route: record.route, reference: record.record.reference } : { pluginId: plugin, route: { connection: connection ?? '' } },
    signal: 'events', enabled: there && !(once && heard !== undefined),
  });
  const events = useMemo(() => followed(read.events).events, [read.events]);
  if (once && heard === undefined && (read.phase === 'ready' || read.phase === 'ended')) hear(events);
  const warnings = useMemo(() => (heard ?? events).filter(({ severity }) => severity === 'warning').slice(0, MOST_WARNINGS), [heard, events]);

  return {
    state: gone ? 'gone' : there ? 'there' : view.state.kind === 'denied' ? 'denied' : view.state.kind === 'failed' ? 'failed' : 'reading',
    container: chosen, log, logState: !speaks ? undefined : log && !refused ? 'lines' : state, runs: status?.state?.running?.startedAt, warnings: there ? warnings : NONE, eventsDenied: there && read.phase === 'error' && read.error?.code === 'FORBIDDEN',
    openLog: there && chosen ? podLogsCommand({ plugin, panel, record: record!, pod, namespace, name, scope, route: { page: podDefinition.detail.page, connection, params: {} } }).container(chosen) : undefined,
  };
}

/** Reads one Pod for as long as it is drawn. A module that the plugin's kinds link to cannot import this file without a circle, so it is handed the component. */
export function PodEvidence({ draw, ...asked }: PodEvidenceOptions & { readonly draw: (read: PodEvidenceRead) => ReactNode }) {
  return draw(usePodEvidence(asked));
}
