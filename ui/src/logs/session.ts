import type { LogOpenOptionsV1, LogSourceSelectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { openSignalLogs, type HostRecord, type LogSession, type SignalLogRequest } from '@omniviewdev/runtime/ui/v2';

// The one request every log target of this plugin makes of the host, for a Pod and for a workload alike: a live session of the plugin's `logs` signal. A session is opened on ONE resource, which the backend resolves into
// its sources: a Pod into its containers, a workload into the containers of the pods it controls. The plugin chooses no source: a first opening has no selection, which is the default one (the sources the backend marks
// default: every container of a Pod, the regular containers of a workload's pods), and the host's own controls (the strip and the picker of the sources) change it from there. It also chooses no label to group them by: the
// backend declares the dimensions of its sources and the host reads them from the signal's catalog.

/** The id of the logs signal (`pkg/plugin/signals/logs.go`). */
const SIGNAL = 'logs';

/** The lines wanted for the whole view, which the backend shares out between the sources at their first opening (each gets at least 50): the tail of 1,000 lines the old actions asked of a Pod. */
const TAIL = 1000;

/** What is read: the resource a session is opened on, as the host holds it, and the plugin that serves it. */
export type LogsRequest = {
  /** The id the plugin is installed under, which the host tells a page. */
  readonly plugin: string;
  /** The resource's record as the host holds it: the address it was admitted under names the resource, and the connection it was admitted for is the one the session reads through. */
  readonly record: HostRecord;
  /** What a first opening reads, when it is not the default selection (the sources the backend marks default): one container of a Pod. The selection the host reopens the target with is the reader's now and takes its place. */
  readonly selection?: LogSourceSelectionV1 | undefined;
  /** How many lines are wanted when nobody chose a time, where it is not the whole view that asks. */
  readonly tail?: number | undefined;
  /** False: what is there now, and nothing that is written later. */
  readonly follow?: boolean | undefined;
  /** What each source of the session is drawn as in the host's strip and picker of the sources (a glyph beside its name, never in a line of the log): the session asks it once for each source it lists. Absent: no source has one. */
  readonly sourceVisual?: SignalLogRequest['sourceVisual'];
};

/**
 * Opens the session of one resource and hands the runtime's store over as it is: it is a kit `LogFeed` and the contract's `LogFeedV1`, so the host reads it with nothing in between. It follows the lines as they are written.
 * `options` are what the host reopens a target with when the reader changes Since or Previous: the selection and the limit the session had, and the options of the resource; a first opening has none.
 * A Since reads the whole range, with no tail. The view's buffer bounds what is kept, and its count of dropped lines says what was not. Without a Since the reading keeps the tail.
 */
export function openLogs({ plugin, record, selection, tail = TAIL, follow = true, sourceVisual }: LogsRequest, options?: LogOpenOptionsV1): LogSession {
  return openSignalLogs({
    plugin,
    connection: record.route.connection,
    // By its address alone: a resource that was made again under its name is the same log, which goes on, or is read again with the next Since.
    subject: { reference: { address: record.record.reference.address } },
    signal: SIGNAL,
    follow,
    tail: options?.since === undefined ? tail : 0,
    selection: options?.selection ?? selection,
    limit: options?.limit,
    since: options?.since,
    previous: options?.previous,
    sourceVisual,
  });
}
