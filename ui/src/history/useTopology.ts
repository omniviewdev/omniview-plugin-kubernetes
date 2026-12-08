import { changeDensityOf, changeTimes, instantFromMillis, observedBandsOf, undatedChangeTimes, type RangePresetValue, type TimeBand, type TimeBucket, type TimeSpan, type TimeZoneMode } from '@omniviewdev/kit';
import { coverageUnitsOf, isCancelledError, type GraphHistoryNeighbourhood, type HistoryHostV1, type ResourceReference } from '@omniviewdev/runtime/ui/v1';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { stripOf } from './axis';
import { sceneOf, type Scene } from './topology';
import { isUnavailable, retryDelay } from './unavailable';
import { useClock } from './useClock';

/** How far around the object the tab reads, in relationships each way. */
const DEPTH = 2;

/** The most resources a read holds. The host's own bound is 250; a tab this size draws what a person can read. */
const MAX_NODES = 60;

/** The most changes the strip's bars are made from: one page. A range with more says so and draws no bars. */
const CHANGES_LIMIT = 500;

/** How often the tab asks again while it follows the live state. */
export const FOLLOW_MS = 30_000;

/** What a read is while the host answers that it is not reading the kind just now (`UNAVAILABLE`): it is asked again until it answers, and it is neither a failure nor an empty answer. */
type Starting = { readonly kind: 'starting' };

export type GraphRead = { readonly kind: 'loading' } | Starting | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly scene: Scene; readonly neighbourhood: GraphHistoryNeighbourhood };

type CoverageRead = { readonly kind: 'loading' } | Starting | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly bands: readonly TimeBand[] | undefined };
type ChangesRead =
  | { readonly kind: 'loading' }
  | Starting
  | { readonly kind: 'failed' }
  | { readonly kind: 'cut' }
  | { readonly kind: 'ready'; readonly times: readonly bigint[]; readonly density: readonly TimeBucket[] };

/** What the time strip is given. */
export type AxisRead = { readonly coverage: CoverageRead; readonly changes: ChangesRead };

export type Topology = {
  readonly graph: GraphRead;
  readonly axis: AxisRead;
  /** `live`, or the instant the graph is of. */
  readonly at: string;
  /** The graph of `at` is being read while the one before is drawn. */
  readonly busy: boolean;
  /** The clock of the strip, as an instant. */
  readonly now: string;
  readonly range: TimeSpan;
  readonly bucketMinutes: number;
  readonly preset: RangePresetValue;
  readonly presets: readonly RangePresetValue[];
  readonly zone: TimeZoneMode;
  readonly following: boolean;
  readonly setAt: (at: string) => void;
  readonly setPreset: (preset: RangePresetValue) => void;
  readonly setZone: (zone: TimeZoneMode) => void;
  readonly retryGraph: () => void;
  readonly retryAxis: () => void;
};

const LOADING = { kind: 'loading' } as const;
const STARTING: Starting = { kind: 'starting' };
const AXIS_LOADING: AxisRead = { coverage: LOADING, changes: LOADING };

/**
 * What the Topology tab reads: the resources around the object and the relationships between them, live or as of an instant, and what the strip under it needs (which stretches were observed, and the changes in the range). The graph follows
 * the live state every thirty seconds, and a time in the past is read once and left alone. A read that is replaced ends, one that fails is `failed` with a retry of its own, and a read that was cut is said to be. A read the host answers
 * `UNAVAILABLE` is `starting` and is asked again after a wait that grows to fifteen seconds; what is already drawn stays drawn meanwhile.
 */
export function useTopology({ history, reference, historyStart, kindName }: { readonly history: HistoryHostV1; readonly reference: ResourceReference; readonly historyStart: string; readonly kindName: (type: string) => string }): Topology {
  const key = JSON.stringify(reference.address);
  const [at, setAt] = useState('live');
  const [chosen, setPreset] = useState<RangePresetValue>('24h');
  const [zone, setZone] = useState<TimeZoneMode>('local');
  const [attempt, setAttempt] = useState({ graph: 0, axis: 0 });
  const [graphHeld, setGraphHeld] = useState<{ readonly key: string; readonly at: string; readonly read: GraphRead }>({ key, at: 'live', read: LOADING });
  const [axisHeld, setAxisHeld] = useState<{ readonly key: string; readonly read: AxisRead }>({ key, read: AXIS_LOADING });
  const clock = useClock(FOLLOW_MS, at === 'live');
  const now = instantFromMillis(clock);
  const graphUnavailable = useRef(0);
  const axisUnavailable = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    history.neighbourhood({ reference, ...(at === 'live' ? {} : { at }), up: DEPTH, down: DEPTH, maxNodes: MAX_NODES }, { signal: controller.signal }).then(
      (neighbourhood) => {
        graphUnavailable.current = 0;
        setGraphHeld({ key, at, read: { kind: 'ready', scene: sceneOf(neighbourhood, kindName), neighbourhood } });
      },
      (error: unknown) => {
        if (isCancelledError(error)) {
          return;
        }

        if (!isUnavailable(error)) {
          setGraphHeld({ key, at, read: { kind: 'failed' } });
          return;
        }

        graphUnavailable.current += 1;
        setGraphHeld((held) => (held.key === key && held.at === at && held.read.kind === 'ready' ? held : { key, at, read: STARTING }));
        timer = setTimeout(() => {
          setAttempt((held) => ({ ...held, graph: held.graph + 1 }));
        }, retryDelay(graphUnavailable.current));
      },
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [history, reference, key, at, clock, attempt.graph, kindName]);

  const graph = graphHeld.key === key ? graphHeld.read : LOADING;
  const busy = graphHeld.key !== key || graphHeld.at !== at;

  const { presets, preset, range, bucketMinutes, start } = stripOf(chosen, now, historyStart);
  const { from, to } = range;
  const units = useMemo(() => (graph.kind === 'ready' ? coverageUnitsOf(graph.neighbourhood.nodes.map((node) => node.resource.reference.address)).units : []), [graph]);
  // The strip is asked again when the range moves, and what it drew stays until the answer comes: only a new object, a new set of populations or a new preset starts it over.
  const axisKey = JSON.stringify([key, units, preset]);

  useEffect(() => {
    if (units.length === 0) {
      return undefined;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const span: TimeSpan = { from, to };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (change: (current: AxisRead) => AxisRead): void => {
      setAxisHeld((current) => ({ key: axisKey, read: change(current.key === axisKey ? current.read : AXIS_LOADING) }));
    };
    // The two reads of the strip are asked again together, once a round however many of them the host answered `UNAVAILABLE`; what the strip already drew stays. A round of two answers ends the wait.
    let answered = 0;
    const answer = (): void => {
      answered += 1;
      if (answered === 2) {
        axisUnavailable.current = 0;
      }
    };
    const askAgain = (): void => {
      if (timer === undefined) {
        axisUnavailable.current += 1;
        timer = setTimeout(() => {
          setAttempt((held) => ({ ...held, axis: held.axis + 1 }));
        }, retryDelay(axisUnavailable.current));
      }
    };
    history.coverage({ units, from, to }, { signal }).then(
      (reply) => {
        answer();
        settle((current) => ({ ...current, coverage: { kind: 'ready', bands: observedBandsOf({ coverage: reply, range: span, recordStart: start, kindName }) } }));
      },
      (error: unknown) => {
        if (isCancelledError(error)) {
          return;
        }

        if (isUnavailable(error)) {
          settle((current) => (current.coverage.kind === 'ready' ? current : { ...current, coverage: STARTING }));
          askAgain();
          return;
        }

        settle((current) => ({ ...current, coverage: { kind: 'failed' } }));
      },
    );
    history.changes({ reference, up: DEPTH, down: DEPTH, from, to, limit: CHANGES_LIMIT }, { signal }).then(
      (reply) => {
        answer();
        const cut = reply.next !== '' || reply.truncation.truncated;
        const times = changeTimes([reply]);
        settle((current) => ({ ...current, changes: cut ? { kind: 'cut' } : { kind: 'ready', times, density: changeDensityOf(times, span, bucketMinutes, undatedChangeTimes([reply])) } }));
      },
      (error: unknown) => {
        if (isCancelledError(error)) {
          return;
        }

        if (isUnavailable(error)) {
          settle((current) => (current.changes.kind === 'ready' || current.changes.kind === 'cut' ? current : { ...current, changes: STARTING }));
          askAgain();
          return;
        }

        settle((current) => ({ ...current, changes: { kind: 'failed' } }));
      },
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [history, reference, units, axisKey, from, to, bucketMinutes, start, attempt.axis, kindName]);

  const axis = axisHeld.key === axisKey ? axisHeld.read : AXIS_LOADING;

  const retryGraph = useCallback(() => {
    setGraphHeld({ key, at, read: LOADING });
    setAttempt((held) => ({ ...held, graph: held.graph + 1 }));
  }, [key, at]);
  const retryAxis = useCallback(() => {
    setAxisHeld({ key: axisKey, read: AXIS_LOADING });
    setAttempt((held) => ({ ...held, axis: held.axis + 1 }));
  }, [axisKey]);

  return { graph, axis, at, busy, now, range, bucketMinutes, preset, presets, zone, following: at === 'live', setAt, setPreset, setZone, retryGraph, retryAxis };
}
