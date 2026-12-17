import { changeDensityOf, changeTimes, instantFromMillis, observedBandsOf, parseInstant, undatedChangeTimes, type RangePresetValue, type TimeBand, type TimeBucket, type TimeSpan, type TimeZoneMode } from '@omniviewdev/kit';
import { coverageUnitsOf, isCancelledError, sameNeighbourhood, sceneOf, settledMillis, type GraphHistoryNeighbourhood, type GraphHistoryResource, type HistoryHostV1, type ResourceReference, type Scene } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { stripOf } from './axis';
import { follow } from './follow';
import { TOPOLOGY_SCENE } from './topology';
import { isUnavailable } from './unavailable';

/** How far around the object the tab reads, in relationships each way: the rings the canvas draws. */
export const DEPTH = 2;

/** The most resources a read holds. The host's own bound is 250; a tab this size draws what a person can read. */
const MAX_NODES = 60;

/** The most changes the strip's bars are made from: one page. A range with more says so and draws no bars. */
const CHANGES_LIMIT = 500;

const KIT = { parseInstant };

/** What a read is while the host answers that it is not reading the kind just now (`UNAVAILABLE`): it is read again by the next change the host tells of, and it is neither a failure nor an empty answer. */
type Starting = { readonly kind: 'starting' };

export type GraphRead = { readonly kind: 'loading' } | Starting | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly scene: Scene<GraphHistoryResource>; readonly neighbourhood: GraphHistoryNeighbourhood };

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
  /** The instant the live graph is as of, as the strip says it: what the last answer is complete up to. It moves when the tab reads, and never by itself. */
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
 * What the Topology tab reads: the resources around the object and the relationships between them, live or as of an instant, and what the strip under it needs (which stretches were observed, and the changes in the range). The live graph is read
 * again when the host says that the history changed, and on no other cause: no timer reads the history, one read is in flight and any number of changes that come meanwhile are one more, and none is made while the host says the tab is not told of
 * changes. A time in the past is read once and left alone. What the strip is as of is the instant the last live answer is complete up to (the clock at the answer when it names none), and it moves when the tab reads and never by itself. The strip is read
 * again for each live answer, and when its range moves. A read that is replaced ends, one that fails is `failed` with a retry of its own (and the next change reads it again), and a read that was cut is said to be. A read the host answers `UNAVAILABLE` is
 * `starting`, and the next change reads it again; what is already drawn stays drawn meanwhile. An answer that says what the last said keeps the last, so that nothing that is drawn is made again for it.
 */
export function useTopology({ history, reference, historyStart, kindName }: { readonly history: HistoryHostV1; readonly reference: ResourceReference; readonly historyStart: string; readonly kindName: (type: string) => string }): Topology {
  const key = JSON.stringify(reference.address);
  const [at, setAt] = useState('live');
  const [chosen, setPreset] = useState<RangePresetValue>('24h');
  const [zone, setZone] = useState<TimeZoneMode>('local');
  const [attempt, setAttempt] = useState({ graph: 0, axis: 0 });
  const [graphHeld, setGraphHeld] = useState<{ readonly key: string; readonly at: string; readonly read: GraphRead }>({ key, at: 'live', read: LOADING });
  const [axisHeld, setAxisHeld] = useState<{ readonly key: string; readonly read: AxisRead }>({ key, read: AXIS_LOADING });
  // The clock of the strip: when the tab was opened, and then what each live answer is complete up to. How many live answers there have been is what asks the strip to be read again.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [answers, setAnswers] = useState(0);
  const now = instantFromMillis(nowMs);

  useEffect(
    () =>
      follow(
        history,
        async (signal) =>
          history.neighbourhood({ reference, ...(at === 'live' ? {} : { at }), up: DEPTH, down: DEPTH, maxNodes: MAX_NODES }, { signal }).then(
            (neighbourhood) => {
              setGraphHeld((held) => {
                const was = held.key === key && held.at === at && held.read.kind === 'ready' ? held.read : undefined;
                return was !== undefined && sameNeighbourhood(was.neighbourhood, neighbourhood) ? held : { key, at, read: { kind: 'ready', scene: sceneOf(neighbourhood, { ...TOPOLOGY_SCENE, kindName }), neighbourhood } };
              });
              if (at === 'live') {
                setNowMs(settledMillis(neighbourhood, KIT) ?? Date.now());
                setAnswers((count) => count + 1);
              }
            },
            (error: unknown) => {
              if (isCancelledError(error)) {
                return;
              }

              setGraphHeld((held) => {
                if (!isUnavailable(error)) {
                  return { key, at, read: { kind: 'failed' } };
                }

                return held.key === key && held.at === at && held.read.kind === 'ready' ? held : { key, at, read: STARTING };
              });
            },
          ),
        { again: () => at === 'live' },
      ),
    [history, reference, key, at, attempt.graph, kindName],
  );

  const graph = graphHeld.key === key ? graphHeld.read : LOADING;
  const busy = graphHeld.key !== key || graphHeld.at !== at;

  const { presets, preset, range, bucketMinutes, start } = stripOf(chosen, now, historyStart);
  const { from, to } = range;
  const units = useMemo(() => (graph.kind === 'ready' ? coverageUnitsOf(Array.from(graph.scene.byId.values(), (node) => node.resource.reference.address)).units : []), [graph]);
  // The strip is asked again when the range moves and for each live answer, and what it drew stays until the answer comes: only a new object, a new set of populations or a new preset starts it over.
  const axisKey = JSON.stringify([key, units, preset]);

  useEffect(() => {
    if (units.length === 0) {
      return undefined;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const span: TimeSpan = { from, to };
    const settle = (change: (current: AxisRead) => AxisRead): void => {
      setAxisHeld((current) => ({ key: axisKey, read: change(current.key === axisKey ? current.read : AXIS_LOADING) }));
    };
    history.coverage({ units, from, to }, { signal }).then(
      (reply) => {
        settle((current) => ({ ...current, coverage: { kind: 'ready', bands: observedBandsOf({ coverage: reply, range: span, recordStart: start, kindName }) } }));
      },
      (error: unknown) => {
        if (isCancelledError(error)) {
          return;
        }

        if (isUnavailable(error)) {
          settle((current) => (current.coverage.kind === 'ready' ? current : { ...current, coverage: STARTING }));
          return;
        }

        settle((current) => ({ ...current, coverage: { kind: 'failed' } }));
      },
    );
    history.changes({ reference, up: DEPTH, down: DEPTH, from, to, limit: CHANGES_LIMIT }, { signal }).then(
      (reply) => {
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
          return;
        }

        settle((current) => ({ ...current, changes: { kind: 'failed' } }));
      },
    );
    return () => {
      controller.abort();
    };
  }, [history, reference, units, axisKey, from, to, bucketMinutes, start, attempt.axis, answers, kindName]);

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
