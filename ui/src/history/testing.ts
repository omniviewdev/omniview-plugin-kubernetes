import { instantFromMillis } from '@omniviewdev/kit';
import { createGraphDouble, type GraphDoubleRead, type GraphOperation } from '@omniviewdev/runtime/ui/testing';
import type {
  GraphCoverage,
  GraphCoverageResult,
  GraphNeighbourhood,
  GraphHistoryRecordedType,
  GraphResource,
  GraphVersion,
  GraphHistoryResult,
  GraphPageInfo,
  ResourceReference,
} from '@omniviewdev/runtime/ui/v2';

import { followedOf, tell } from './fakeBinding';
import type { PageGraph } from './pageGraph';

// What the tests of the History and Topology tabs are built from: a Pod and a Deployment of one connection, the versions and neighbourhoods the host would answer for them, and what the host says it records. The history is the test
// double's (`createPageGraph` of the runtime's entry): nothing here reads a host.

export const POD = 'k8s:/pods';
export const DEPLOYMENT = 'k8s:apps/deployments';
export const REPLICA_SET = 'k8s:apps/replicasets';
export const CONFIG_MAP = 'k8s:/configmaps';

/** The instant of a time written as ISO text. */
export const at = (iso: string): string => instantFromMillis(Date.parse(iso));

export const referenceOf = (type: string, id: string, namespace = 'shop'): ResourceReference => ({ address: { provider: 'kubernetes', authority: 'authority-1', type, scope: [{ dimension: 'namespace', value: namespace }], id } });

export const POD_REFERENCE = referenceOf(POD, 'web-7d9');
export const DEPLOYMENT_REFERENCE = referenceOf(DEPLOYMENT, 'web');

export const HISTORY_START = at('2026-12-01T00:00:00Z');

export const COVERAGE: GraphCoverage = { partial: false, unobserved: [], unobservedTotal: 0, historyStart: HISTORY_START, beforeHistoryStart: false, skipped: [] };
export const COMPLETE = { truncated: false, causes: [] } as const;

export function versionOf(over: Partial<GraphVersion> & { readonly from: string }): GraphVersion {
  return { fromGap: '', to: '', toGap: '', incarnation: 'uid-1', labels: {}, withheldLabels: [], attributes: null, endReason: '', sourceRevision: '1', eventTime: '', endEventTime: '', ...over };
}

export const versionsOf = (list: readonly GraphVersion[], over: Partial<GraphHistoryResult> = {}): GraphHistoryResult => ({ versions: list, next: '', coverage: COVERAGE, truncation: COMPLETE, ...over });

/** What the coverage of the object's population says: observed since the start of the history, with the gaps given. */
export function coverageOf(gaps: ReadonlyArray<{ readonly from: string; readonly to: string }> = []): GraphCoverageResult {
  return { populations: [{ population: { type: POD, scope: 'namespace=shop' }, firstObserved: HISTORY_START, observedSince: HISTORY_START, gaps }], coverage: COVERAGE, truncation: COMPLETE };
}

export const recordedOf = (type: string, over: Partial<GraphHistoryRecordedType> = {}): GraphHistoryRecordedType => ({ type, state: 'recording', partial: false, details: 'recorded', ...over });

export function infoOf(types: readonly GraphHistoryRecordedType[], over: Partial<GraphPageInfo> = {}): GraphPageInfo {
  return { available: true, historyStart: HISTORY_START, neighbourhoodDepth: 2, recording: { connected: true, environment: true, types, unrecordedRelationships: [] }, ...over };
}

const resourceOf = ({ address }: ResourceReference): GraphResource => ({ pluginID: 'kubernetes', route: { connection: 'north' }, reference: { address }, addressKey: JSON.stringify(address) });

/** A neighbourhood: the first resource is the one asked about; `depth` is signed, as the host's is. */
export function neighbourhoodOf(
  nodes: ReadonlyArray<{ readonly reference: ResourceReference; readonly depth: number; readonly state?: 'live' | 'historical' | 'removed'; readonly unresolved?: boolean }>,
  edges: ReadonlyArray<{ readonly source: number; readonly target: number; readonly type: string; readonly label?: string; readonly from?: string; readonly to?: string }> = [],
  over: Partial<GraphNeighbourhood> = {},
): GraphNeighbourhood {
  return {
    nodes: nodes.map(({ reference, depth, state = 'live', unresolved = false }) => ({ resource: resourceOf(reference), depth, state, unresolved })),
    edges: edges.map(({ source, target, type, label = '', from = HISTORY_START, to = '' }) => ({ source, target, type, label, from, to })),
    coverage: COVERAGE,
    truncation: COMPLETE,
    ...over,
  };
}

let pages = 0;

/**
 * The graph of a page under test: the runtime's double of `ctx.graph`, and the followed reads a test moves. `change` says what the host's followed reads would: `data` moves the changes, `recording` the info, and `info` is what the followed `info`
 * now holds (it moves too).
 */
export function createPageGraph(show?: Parameters<typeof createGraphDouble>[0]) {
  pages += 1;
  const double = createGraphDouble(show);
  const connection = `history-${String(pages)}`;
  const store = followedOf(connection);
  const page: PageGraph = { host: double.host, pluginID: 'kubernetes', route: { connection } };
  const sides = (of?: 'info' | 'changes') => (of === undefined ? [store.info, store.changes] : [store[of]]);

  return {
    page,
    host: double.host,
    reads: (): readonly GraphDoubleRead[] => double.reads(),
    readsOf: <Operation extends GraphOperation>(operation: Operation) => double.readsOf(operation),
    shown: double.shown,
    change: (flags: { readonly data?: boolean; readonly recording?: boolean; readonly record?: boolean; readonly info?: GraphPageInfo } = {}): void => {
      if (flags.data === true) {
        tell(store.changes, { moved: store.changes.told.moved + 1 });
      }

      if (flags.recording === true || flags.info !== undefined) {
        tell(store.info, { moved: store.info.told.moved + 1, data: flags.info ?? store.info.told.data });
      }
    },
    live: (live: boolean, of?: 'info' | 'changes'): void => {
      for (const side of sides(of)) {
        tell(side, { live });
      }
    },
    /** The host refuses the view of the changes, or follows it again. */
    refuse: (refused: boolean): void => {
      tell(store.changes, { refused });
    },
    /** What the followed changes were last asked. */
    following: (): unknown => store.changes.request,
    /** How often the page asked for the followed changes again. */
    asked: (): number => store.changes.refreshes,
    listening: (): { readonly info: number; readonly changes: number } => ({ info: store.info.listeners.size, changes: store.changes.listeners.size }),
  };
}

export type PageGraphDouble = ReturnType<typeof createPageGraph>;

/** What a read about an object of this page is asked of: the plugin, the connection and the object. */
export const targetOf = (history: PageGraphDouble, reference: ResourceReference) => ({ pluginID: history.page.pluginID, route: history.page.route, reference });
