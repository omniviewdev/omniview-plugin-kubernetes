import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, isObject, member, metadataOf, text, type ObjectMeta } from '../object';

// The part of a core Event that the list and the page read. The same object is written two ways: by the core API, with `count`, `firstTimestamp`, `lastTimestamp` and `source`, and through events.k8s.io,
// with `eventTime`, `series` and `reportingComponent` (where the core view reads it). Anything the object does not hold is absent here, and stays absent downstream (`../object.ts`).

/** `involvedObject`: what the Event is about. */
export type InvolvedObject = {
  readonly apiVersion?: string;
  readonly kind?: string;
  readonly name?: string;
  readonly namespace?: string;
};

export type EventObject = {
  readonly metadata?: ObjectMeta;
  readonly type?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly count?: number;
  readonly firstTimestamp?: string;
  readonly lastTimestamp?: string;
  readonly eventTime?: string;
  readonly series?: { readonly count?: number; readonly lastObservedTime?: string };
  readonly involvedObject?: InvolvedObject;
  /** `source.component`, else `reportingComponent`. */
  readonly source?: string;
};

/** A text that says something: the API writes `""` for a field it has no value for. */
const said = (value: unknown): string | undefined => text(value) || undefined;

function toEvent(value: unknown): EventObject {
  if (!isObject(value)) {
    return {};
  }

  const { involvedObject, series } = value;
  return {
    metadata: metadataOf(value.metadata),
    type: said(value.type),
    reason: said(value.reason),
    message: text(value.message)?.trim() || undefined,
    count: count(value.count),
    firstTimestamp: text(value.firstTimestamp),
    lastTimestamp: text(value.lastTimestamp),
    eventTime: text(value.eventTime),
    series: isObject(series) ? { count: count(series.count), lastObservedTime: text(series.lastObservedTime) } : undefined,
    involvedObject: isObject(involvedObject)
      ? { apiVersion: said(involvedObject.apiVersion), kind: said(involvedObject.kind), name: said(involvedObject.name), namespace: said(involvedObject.namespace) }
      : undefined,
    source: said(member(value.source, 'component')) ?? said(value.reportingComponent),
  };
}

/** The Event a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function eventObject(host: HostRecord): EventObject {
  return toEvent(host.record.body);
}
