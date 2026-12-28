import type { LogOpenOptionsV1, LogSourceSelectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { exactBody, openLogSession, type HostRecord, type LogSession, type LogSessionOpenRequest } from '@omniviewdev/runtime/ui/v2';

// The one request every log target of this plugin makes of the host's log session API (`openLogSession` of the runtime's curated entry, log contract v2), for a Pod and for a workload alike. A session is opened on ONE
// resource, which the backend resolves into its sources: a Pod into its containers, a workload into the containers of the pods it controls. The plugin chooses no source: a first opening has no selection, which is the
// default one (the sources the backend marks default: every container of a Pod, the regular containers of a workload's pods), and the host's own controls (the strip and the picker of the sources) change it from there. It
// also chooses no label to group them by and no target: the backend declares the dimensions of its sources and the host reads them from the session.

/** The lines wanted for the whole view, which the backend shares out between the sources at their first opening (each gets at least 50): the tail of 1,000 lines the old actions asked of a Pod. */
const TAIL_BUDGET = 1000;

/** No tail limit. The runtime reads an absent budget as its default of 1,000 lines, so a reading that wants no limit says 0. */
const NO_TAIL = 0;

/** What is read: the resource a session is opened on, as the plugin knows it, and the plugin that serves it. */
export type LogsRequest = {
  /** The id the plugin is installed under, which the host tells a page. */
  readonly plugin: string;
  /** The plugin's key for the kind of resource (`k8s:apps/deployments`): the resource its `GetSupportedResources` lists. */
  readonly key: string;
  /** The resource's name, which is its id. */
  readonly name: string;
  /** The resource's record as the host holds it: its body and the reference it was admitted under are what the backend reads the resource from, and the connection it was admitted for is the one the session reads through. */
  readonly record: HostRecord;
  /** What a first opening reads, when it is not the default selection (the sources the backend marks default): one container of a Pod. The selection the host reopens the target with is the reader's now and takes its place. */
  readonly selection?: LogSourceSelectionV1 | undefined;
  /** How many lines are wanted when nobody chose a time, where it is not the whole view that asks. */
  readonly tail?: number | undefined;
  /** False: what is there now, and nothing that is written later. */
  readonly follow?: boolean | undefined;
  /** What each source of the session is drawn as in the host's strip and picker of the sources (a glyph beside its name, never in a line of the log): the session asks it once for each source it lists. Absent: no source has one. */
  readonly sourceVisual?: LogSessionOpenRequest['sourceVisual'];
};

/**
 * Opens the session of one resource and hands the runtime's store over as it is: it is a kit `LogFeed` and the contract's `LogFeedV1`, so the host reads it with nothing in between. It follows the lines as they are written.
 * `options` are what the host reopens a target with when the reader changes Since or Previous: the selection and the limit the session had, and the options of the resource; a first opening has none. The host says Since as
 * `since`, a time; the runtime reads it as `sinceTime`, so it is said here under that name (a request that carried `since` would lose the reader's Since without a word).
 * A Since reads the whole range, with no tail: the budget is said as 0, as the runtime would otherwise apply its 1,000 lines to the range too. The view's buffer bounds what is kept, and its count of dropped lines says
 * what was not. Without a Since the reading keeps the tail budget.
 */
export function openLogs({ plugin, key, name, record, selection, tail = TAIL_BUDGET, follow = true, sourceVisual }: LogsRequest, options?: LogOpenOptionsV1): LogSession {
  return openLogSession({
    plugin,
    connection: record.route.connection,
    origins: [{ resourceKey: key, resourceId: name, resourceData: exactBody(record.record), reference: record.record.reference, route: record.route }],
    follow,
    tailBudget: options?.since === undefined ? tail : NO_TAIL,
    selection: options?.selection ?? selection,
    limit: options?.limit,
    sinceTime: options?.since,
    previous: options?.previous,
    sourceVisual,
  });
}
