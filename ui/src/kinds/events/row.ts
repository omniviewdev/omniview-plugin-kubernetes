import type { KindRow } from '../definition';
import type { ObjectRef } from '../detail/overview';
import { timeOf } from '../fields';
import { identityOf, rowModel } from '../rows';
import { statusOf, type KindStatus } from '../status';

import { eventObject, type EventObject } from './object';

/** What the list holds of one Event. A field the object does not hold is undefined. */
export type EventRow = KindRow & {
  /** `type`: `Normal` or `Warning`. */
  readonly type: string | undefined;
  readonly status: KindStatus | undefined;
  readonly reason: string | undefined;
  readonly message: string | undefined;
  /** How many times it happened, as kubectl counts: the series' count, else `count`, else once. */
  readonly count: number;
  readonly firstSeen: number | undefined;
  readonly lastSeen: number | undefined;
  readonly source: string | undefined;
  /** `Kind/name` of the object it is about. */
  readonly object: string | undefined;
  /** That object, as a reference to ask the registry about. */
  readonly involved: ObjectRef | undefined;
  /** Whether it is of a built-in API group: only then is its Kind one of the kinds this plugin has a page for. A custom resource may be a `Service` of its own. */
  readonly builtin: boolean;
};

/** The groups the API server itself serves (the backend's `nativeBuiltinGroup`): the core group, apps, batch, autoscaling, policy and `*.k8s.io`. */
const BUILTIN_GROUP = /^(?:|apps|batch|autoscaling|policy|.+\.k8s\.io)$/;

const groupOf = (apiVersion: string | undefined): string => (apiVersion?.includes('/') ? apiVersion.slice(0, apiVersion.indexOf('/')) : '');

/** kubectl's LAST SEEN and FIRST SEEN (`printEvent`): a series' last observation wins; an Event with no timestamps says its `eventTime`. */
function seen({ firstTimestamp, lastTimestamp, eventTime, series }: EventObject): { readonly first: number | undefined; readonly last: number | undefined } {
  const first = timeOf(eventTime) ?? timeOf(firstTimestamp);
  return { first, last: series === undefined ? (timeOf(lastTimestamp) ?? first) : timeOf(series.lastObservedTime) };
}

// The Events' rows: one per record object, computed once (`../rows.ts`).
export const { row: eventRow, rows: eventRows, searchText: eventSearchText, record: eventRecord } = rowModel(
  (host): EventRow => {
    const event = eventObject(host);
    const { kind, name, namespace, apiVersion } = event.involvedObject ?? {};
    const { first, last } = seen(event);
    return {
      ...identityOf(host, event, false),
      type: event.type,
      status: statusOf(event.type),
      reason: event.reason,
      message: event.message,
      count: event.series?.count ?? (event.count || 1),
      firstSeen: first,
      lastSeen: last,
      source: event.source,
      object: kind === undefined || name === undefined ? undefined : `${kind}/${name}`,
      involved: kind === undefined || name === undefined ? undefined : { kind, name, namespace },
      builtin: BUILTIN_GROUP.test(groupOf(apiVersion)),
    };
  },
  (row) => [row.name, row.namespace, row.type, row.reason, row.object, row.message, row.source],
  true,
);
