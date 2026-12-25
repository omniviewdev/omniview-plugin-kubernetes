import { jsonToValue, useBinding, valueToJSON, type BindingResult, type DataState, type HostRecord, type ReadBinding, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo } from 'react';

import { decodeNamespaceLimits, decodeNamespaceSummary, NAMESPACE_LIMITS_ACTION, NAMESPACE_SUMMARY_ACTION, type NamespaceLimits, type NamespaceSummary } from './summary';

/** How an answer stands to the cluster: whether the host keeps it current as the objects of the Namespace change, when it last confirmed it, and whether it is all of what the read names. */
export type SummaryStanding = {
  /** The host runs the read again when an object of a kind it counts changes in the Namespace. When it does not (what the action follows is not being watched), the answer is what the cluster said at `asOf` and nothing moves it but a person's Refresh. */
  readonly following: boolean;
  /** Epoch milliseconds of the last run that answered, when the host says. */
  readonly asOf: number | undefined;
  /** The answer is whole: the host's coverage is complete and no bound cut it short. A count is exact only then, and only when the backend does not say it is `atLeast`. */
  readonly exhaustive: boolean;
};

/** What the read of a Namespace's quotas and limit ranges is, which is a read of its own: on its way, refused to the person, failed, or answered. */
export type LimitsRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly limits: NamespaceLimits; readonly asOf: number | undefined };

/** What the read of what a Namespace holds is: on its way, refused to the person, failed, or answered. The quotas and the limit ranges are told by a read of their own, so that the summary can be answered without them and they are not read again with it. */
export type SummaryRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly summary: NamespaceSummary; readonly standing: SummaryStanding; readonly limits: LimitsRead };

const LOADING = { kind: 'loading' } as const satisfies SummaryRead;
const DENIED = { kind: 'denied' } as const satisfies SummaryRead;
const FAILED = { kind: 'failed' } as const satisfies SummaryRead;

/** Both actions take no input, and their schemas say an object: the input is the empty one. The host sends the null value for a read that names none, which those schemas refuse. */
const NO_INPUT = jsonToValue({});

/** What an answer decodes to, or none for an answer of any other shape than the backend gives: nothing of it reaches a section. */
function decoded<T>(data: Value | undefined, decode: (json: unknown) => T): T | undefined {
  if (data === undefined) {
    return undefined;
  }

  try {
    return decode(valueToJSON(data));
  } catch {
    return undefined;
  }
}

function timeOf(text: string | undefined): number | undefined {
  const time = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isNaN(time) ? undefined : time;
}

/** When the oldest of what a Namespace page draws and nothing keeps current was read: its quotas and limit ranges, which nothing follows, and its counts where they are not followed. */
export function namespaceReadAt(read: SummaryRead): number | undefined {
  if (read.kind !== 'ready') {
    return undefined;
  }

  const { standing, limits } = read;
  const bounded = limits.kind === 'ready' && limits.limits.quotas.items.length + limits.limits.limitRanges.items.length > 0;
  const times = [bounded ? limits.asOf : undefined, standing.following ? undefined : standing.asOf].filter((time) => time !== undefined);
  return times.length === 0 ? undefined : Math.min(...times);
}

/**
 * What the host's state of the summary says of the answer it holds. An answer is drawn only while the state says it is ready: a failed run leaves the host holding the last answer, but a count that the cluster no longer confirms is not drawn as a
 * count, so a failure is the failure's words and Retry. A denial is the person's own refusal; an object that is gone or that another has replaced is no object to count in, and says it failed.
 */
function readOf(summary: NamespaceSummary | undefined, { phase, freshness, coverage, truncated, asOf }: DataState, limits: LimitsRead): SummaryRead {
  switch (phase) {
    case 'idle':
    case 'loading':
      return LOADING;
    case 'ready': {
      if (summary === undefined) {
        return FAILED;
      }

      return { kind: 'ready', summary, standing: { following: freshness === 'live', asOf: timeOf(asOf), exhaustive: coverage === 'complete' && truncated === undefined }, limits };
    }
    case 'denied':
      return DENIED;
    case 'failed':
    case 'unavailable':
    case 'not-found':
    case 'replaced':
      return FAILED;
  }
}

/** The same for the quotas and the limit ranges. Whether they are followed does not matter: nothing follows them. */
function limitsOf(limits: NamespaceLimits | undefined, { phase, asOf }: DataState): LimitsRead {
  switch (phase) {
    case 'idle':
    case 'loading':
      return { kind: 'loading' };
    case 'ready':
      return limits === undefined ? { kind: 'failed' } : { kind: 'ready', limits, asOf: timeOf(asOf) };
    case 'denied':
      return { kind: 'denied' };
    case 'failed':
    case 'unavailable':
    case 'not-found':
    case 'replaced':
      return { kind: 'failed' };
  }
}

/** A read of one action for the object of the record, named only once the page holds the record. */
function useRead(plugin: string, action: string, record: HostRecord | undefined): BindingResult<Value | undefined> {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<ReadBinding | undefined>(
    () => (route === undefined || reference === undefined ? undefined : { source: 'read', plugin, action, target: { route, reference }, params: NO_INPUT }),
    [plugin, action, route, reference],
  );
  return useBinding(binding);
}

/**
 * Reads what a Namespace holds from the plugin's backend through two `read` bindings. The summary (`kubernetes.namespace-summary.v1`: the counts and the workloads) declares what it follows: the kinds it counts, in this Namespace, at most once in 2 s, so
 * the host runs it again when an object of one of them is added, changed or removed there, and tells the new answer. The quotas and the limit ranges (`kubernetes.namespace-limits.v1`) are a read of their own that nothing follows: they are read when
 * the page opens and when a person asks, and a change in the Namespace does not read them again. Nothing here asks again, and no timer does: `retry`, and the page's Refresh (`onRefresh`), ask the host to read both again (at most once in 5 s
 * for each). An answer that says what the last said is not told again, so nothing that is drawn is drawn again for it. `record` is the page's own record of the Namespace: nothing is read until the page has it.
 */
export function useNamespaceSummary(plugin: string, record: HostRecord | undefined, onRefresh?: (listener: () => void) => () => void): { readonly read: SummaryRead; readonly retry: () => void } {
  const summaryResult = useRead(plugin, NAMESPACE_SUMMARY_ACTION, record);
  const limitsResult = useRead(plugin, NAMESPACE_LIMITS_ACTION, record);
  const summary = useMemo(() => decoded(summaryResult.data, decodeNamespaceSummary), [summaryResult.data]);
  const limits = useMemo(() => decoded(limitsResult.data, decodeNamespaceLimits), [limitsResult.data]);
  const limitsRead = useMemo(() => limitsOf(limits, limitsResult.state), [limits, limitsResult.state]);
  // Whether the read names anything, not which object names it: a new revision of the Namespace's own record is a new binding of the same value, and is no new answer.
  const named = record !== undefined;
  const read = useMemo(() => (named ? readOf(summary, summaryResult.state, limitsRead) : LOADING), [named, summary, summaryResult.state, limitsRead]);
  const refreshSummary = summaryResult.refresh;
  const refreshLimits = limitsResult.refresh;
  const retry = useCallback(() => {
    // One refusal (the host reads an upstream again at most once in 5 s) is no reason to leave the other unread, and is no failure of the page.
    Promise.allSettled([refreshSummary(), refreshLimits()]).catch(() => undefined);
  }, [refreshSummary, refreshLimits]);
  useEffect(() => onRefresh?.(retry), [onRefresh, retry]);
  return { read, retry };
}
