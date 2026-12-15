import { instantFromMillis } from '@omniviewdev/kit';
import type {
  GraphHistoryCoverage,
  GraphHistoryCoverageResult,
  GraphHistoryNeighbourhood,
  GraphHistoryRecordedType,
  GraphHistoryResource,
  GraphHistoryVersion,
  GraphHistoryVersions,
  HistoryInfoV1,
  ResourceReference,
} from '@omniviewdev/runtime/ui/v2';

// What the tests of the History and Topology tabs are built from: a Pod and a Deployment of one connection, the versions and neighbourhoods the host would answer for them, and what the host says it records. The history is the test
// double's (`createHistoryDouble` of the runtime's entry): nothing here reads a host.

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

export const COVERAGE: GraphHistoryCoverage = { partial: false, unobserved: [], unobservedTotal: 0, historyStart: HISTORY_START, beforeHistoryStart: false };
export const COMPLETE = { truncated: false, causes: [] } as const;

export function versionOf(over: Partial<GraphHistoryVersion> & { readonly from: string }): GraphHistoryVersion {
  return { fromGap: '', to: '', toGap: '', incarnation: 'uid-1', labels: {}, withheldLabels: [], attributes: null, endReason: '', sourceRevision: '1', eventTime: '', endEventTime: '', ...over };
}

export const versionsOf = (list: readonly GraphHistoryVersion[], over: Partial<GraphHistoryVersions> = {}): GraphHistoryVersions => ({ versions: list, next: '', coverage: COVERAGE, truncation: COMPLETE, ...over });

/** What the coverage of the object's population says: observed since the start of the history, with the gaps given. */
export function coverageOf(gaps: ReadonlyArray<{ readonly from: string; readonly to: string }> = []): GraphHistoryCoverageResult {
  return { populations: [{ population: { environment: 'env', type: POD, scope: 'namespace=shop' }, firstObserved: HISTORY_START, observedSince: HISTORY_START, gaps }], coverage: COVERAGE, truncation: COMPLETE };
}

export const recordedOf = (type: string, over: Partial<GraphHistoryRecordedType> = {}): GraphHistoryRecordedType => ({ type, state: 'recording', partial: false, details: 'recorded', ...over });

export function infoOf(types: readonly GraphHistoryRecordedType[], over: Partial<HistoryInfoV1> = {}): HistoryInfoV1 {
  return { available: true, historyStart: HISTORY_START, neighbourhoodDepth: 2, recording: { connected: true, environment: true, types, unrecordedRelationships: [] }, ...over };
}

const resourceOf = ({ address }: ResourceReference): GraphHistoryResource => ({ pluginID: 'kubernetes', route: { connection: 'north' }, reference: { address }, addressKey: JSON.stringify(address) });

/** A neighbourhood: the first resource is the one asked about; `depth` is signed, as the host's is. */
export function neighbourhoodOf(
  nodes: ReadonlyArray<{ readonly reference: ResourceReference; readonly depth: number; readonly state?: 'live' | 'historical' | 'removed'; readonly unresolved?: boolean }>,
  edges: ReadonlyArray<{ readonly source: number; readonly target: number; readonly type: string; readonly label?: string; readonly from?: string; readonly to?: string }> = [],
  over: Partial<GraphHistoryNeighbourhood> = {},
): GraphHistoryNeighbourhood {
  return {
    nodes: nodes.map(({ reference, depth, state = 'live', unresolved = false }) => ({ resource: resourceOf(reference), depth, state, unresolved })),
    edges: edges.map(({ source, target, type, label = '', from = HISTORY_START, to = '' }) => ({ source, target, type, label, from, to })),
    coverage: COVERAGE,
    truncation: COMPLETE,
    ...over,
  };
}
