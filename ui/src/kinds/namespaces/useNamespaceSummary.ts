import { useBinding, valueToJSON, type DataState, type HostRecord, type ReadBinding, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo } from 'react';

import { decodeNamespaceSummary, NAMESPACE_SUMMARY_ACTION, type NamespaceSummary } from './summary';

/** How an answer stands to the cluster: whether the host keeps it current as the objects of the Namespace change, when it last confirmed it, and whether it is all of what the read names. */
export type SummaryStanding = {
  /** The host runs the read again when an object of a kind it counts changes in the Namespace. When it does not (what the action follows is not being watched), the answer is what the cluster said at `asOf` and nothing moves it but a person's Refresh. */
  readonly following: boolean;
  /** Epoch milliseconds of the last run that answered, when the host says. */
  readonly asOf: number | undefined;
  /** The answer is whole: the host's coverage is complete and no bound cut it short. A count is exact only then, and only when the backend does not say it is `atLeast`. */
  readonly exhaustive: boolean;
};

/** What the read of what a Namespace holds is: on its way, refused to the person, failed, or answered. */
export type SummaryRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly summary: NamespaceSummary; readonly standing: SummaryStanding };

const LOADING = { kind: 'loading' } as const satisfies SummaryRead;
const DENIED = { kind: 'denied' } as const satisfies SummaryRead;
const FAILED = { kind: 'failed' } as const satisfies SummaryRead;

/** The summary an answer holds, or none for an answer of any other shape than the backend gives: nothing of it reaches a section. */
function decoded(data: Value | undefined): NamespaceSummary | undefined {
  if (data === undefined) {
    return undefined;
  }

  try {
    return decodeNamespaceSummary(valueToJSON(data));
  } catch {
    return undefined;
  }
}

/**
 * What the host's state of the read says of the answer it holds. An answer is drawn only while the state says it is ready: a failed run leaves the host holding the last answer, but a count that the cluster no longer confirms is not drawn as a count,
 * so a failure is the failure's words and Retry. A denial is the person's own refusal; an object that is gone or that another has replaced is no object to count in, and says it failed.
 */
function readOf(summary: NamespaceSummary | undefined, { phase, freshness, coverage, truncated, asOf }: DataState): SummaryRead {
  switch (phase) {
    case 'idle':
    case 'loading':
      return LOADING;
    case 'ready': {
      if (summary === undefined) {
        return FAILED;
      }

      const confirmed = asOf === undefined ? Number.NaN : Date.parse(asOf);
      return { kind: 'ready', summary, standing: { following: freshness === 'live', asOf: Number.isNaN(confirmed) ? undefined : confirmed, exhaustive: coverage === 'complete' && truncated === undefined } };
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

/**
 * Reads what a Namespace holds from the plugin's backend (`kubernetes.namespace-summary.v1`) through a `read` binding. The action declares what it follows: the kinds it counts, in this Namespace, at most once in 2 s, so the host runs it again
 * when an object of one of them is added, changed or removed there, and tells the new answer. Nothing here asks again, and no timer does: the quotas and the limit ranges are not followed, so they are read when the page opens and when a person asks
 * (`retry`, or the page's Refresh), and the answer says so (`SummaryStanding`). An answer that says what the last said is not told again, so nothing that is drawn is drawn again for it. `record` is the page's own record of the Namespace: nothing is
 * read until the page has it.
 */
export function useNamespaceSummary(plugin: string, record: HostRecord | undefined): { readonly read: SummaryRead; readonly retry: () => void } {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<ReadBinding | undefined>(
    () => (route === undefined || reference === undefined ? undefined : { source: 'read', plugin, action: NAMESPACE_SUMMARY_ACTION, target: { route, reference } }),
    [plugin, route, reference],
  );
  const { data, state, refresh } = useBinding(binding);
  const summary = useMemo(() => decoded(data), [data]);
  // Whether the read names anything, not which object names it: a new revision of the Namespace's own record is a new binding of the same value, and is no new answer.
  const named = binding !== undefined;
  const read = useMemo(() => (named ? readOf(summary, state) : LOADING), [named, summary, state]);
  const retry = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return { read, retry };
}
