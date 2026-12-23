import { formatElapsed, type TimelineMark, type TimelineRow, type TimelineSpan } from '@omniviewdev/kit';

import type { ContainerStateDetail, ContainerStatusDetail, PodDetail } from '../pod/data/object';
import { containersOf } from '../pod/overview/model';

import { entryIdOf, type ContainerKind } from './containers';
import { nowMark } from './probes';

// How a Pod started, as rows of one timeline on an axis that begins when the Pod was made: what each init container did (a bar from its start to its end), what each container that runs does (a bar from its start to the end of the axis, open, for it goes on),
// what a container that has not started waits in (stripes from the stage before it), what a container in the back-off of a crash loop did before and waits in (a bar for the run that ended, in the tone of its exit, and stripes from where it ended), and the
// moments the platform says it scheduled, initialized and readied the Pod, on a row of the Pod's own. The axis ends where the Pod became ready, where it ended (a Pod that ran and is over), or, while it is not ready, at the moment: the one thing that is not
// the Pod's. The instant is given and never read, so a Pod and an instant map to the same value in a test, in a browser and in a different year.

export type StartupModel = {
  /** The unit of the axis, and of every position of the rows: the shortest that keeps its numbers small. */
  readonly unit: 's' | 'min' | 'h';
  /** From the Pod's making, in `unit`. */
  readonly domain: readonly [number, number];
  readonly rows: readonly TimelineRow[];
  /** A line at the moment, while the axis follows it. */
  readonly now?: TimelineMark | undefined;
};

/** A time earlier than the Pod itself by more than this is no time: the platform writes the zero time (`0001-01-01T00:00:00Z`) for what never started, and the clocks of two machines differ by less. */
const SKEW = 60_000;

const timeOf = (text: string | undefined): number | undefined => {
  const at = Date.parse(text ?? '');
  return Number.isNaN(at) ? undefined : at;
};

type Facts = {
  /** Epoch milliseconds the Pod was made. */
  readonly created: number;
  readonly moment: (text: string | undefined) => number | undefined;
  readonly scheduled: number | undefined;
  readonly initialized: number | undefined;
  readonly ready: number | undefined;
  /** The Pod ran and is over: nothing more will start. */
  readonly over: boolean;
};

function factsOf(pod: PodDetail): Facts | undefined {
  const created = timeOf(pod.metadata.creationTimestamp);
  if (created === undefined) {
    return undefined;
  }

  const moment = (text: string | undefined): number | undefined => {
    const at = timeOf(text);
    return at === undefined || at < created - SKEW ? undefined : at;
  };
  const trueAt = (type: string): number | undefined => moment(pod.status.conditions?.find((condition) => condition.type === type && condition.status === 'True')?.lastTransitionTime);
  return { created, moment, scheduled: trueAt('PodScheduled'), initialized: trueAt('Initialized'), ready: trueAt('Ready'), over: pod.status.phase === 'Succeeded' || pod.status.phase === 'Failed' };
}

/**
 * The instant a count of how long the Pod has been starting begins at, while the axis follows the moment: the Pod was made, is not ready and is not over. Absent for a Pod whose axis is fixed, which has no clock. A Pod that says no time it was made has no startup.
 */
export function startupClock(pod: PodDetail): number | undefined {
  const facts = factsOf(pod);
  return facts === undefined || facts.ready !== undefined || facts.over ? undefined : facts.created;
}

/** A run that ended, with both its times. */
type Ended = { readonly start: number; readonly end: number };

/** What a container did, from the status the platform gives it: when its current run began and, for one that ended, when. */
type Run = Ended | { readonly start: number; readonly end?: undefined };

/** The run of which the platform says both times: a container that never started has the zero time for its start, which is no time. */
function endedRun(terminated: ContainerStateDetail['terminated'], moment: Facts['moment']): Ended | undefined {
  const start = moment(terminated?.startedAt);
  const end = moment(terminated?.finishedAt);
  return start === undefined || end === undefined ? undefined : { start, end };
}

function runOf(status: ContainerStatusDetail | undefined, moment: Facts['moment']): Run | undefined {
  const { running, terminated } = status?.state ?? {};
  if (running !== undefined) {
    const start = moment(running.startedAt);
    return start === undefined ? undefined : { start, end: undefined };
  }

  return endedRun(terminated, moment);
}

/** What a container that waits did before it: the run that ended, when the platform gives both its times, and the moment it ended, which a run that never started (a `StartError`) has as well. Nothing for a container that does not wait, or that never ran. */
type Before = { readonly run: Ended | undefined; readonly end: number };

function beforeOf(status: ContainerStatusDetail | undefined, moment: Facts['moment']): Before | undefined {
  const terminated = status?.lastState?.terminated;
  const end = status?.state?.waiting === undefined ? undefined : moment(terminated?.finishedAt);
  return end === undefined ? undefined : { run: endedRun(terminated, moment), end };
}

/** A run that ended, as a bar: it says what ended it and the exit, in the tone of an error unless the exit is zero. */
function endedSpan(terminated: ContainerStateDetail['terminated'], run: Ended, place: (at: number) => number): TimelineSpan {
  const code = terminated?.exitCode;
  const word = terminated?.reason === undefined || terminated.reason === '' ? 'Terminated' : terminated.reason;
  return { from: place(run.start), to: place(run.end), label: code === undefined ? word : `${word}, exit ${String(code)}`, ...(code === undefined || code === 0 ? {} : { tone: 'error' as const }) };
}

const took = (run: Ended): string => formatElapsed((run.end - run.start) / 1_000);

const KINDS: readonly ContainerKind[] = ['init', 'regular'];

/** The unit of an axis `seconds` long, and how many seconds it is: seconds up to five minutes, minutes up to three hours, hours after. */
function unitOf(seconds: number): { readonly unit: StartupModel['unit']; readonly size: number } {
  return seconds < 300 ? { unit: 's', size: 1 } : seconds < 3 * 3_600 ? { unit: 'min', size: 60 } : { unit: 'h', size: 3_600 };
}

/**
 * How `pod` started, at `now`. Nothing for a Pod that says no time it was made. A container is drawn by what the platform says of its current run; one that has not begun waits from the stage before it: the moment the Pod was scheduled, the end of the
 * init container before it, the moment the init containers were done. One that ran, ended and waits again (the back-off of a crash loop) draws the run that ended and waits from where it ended, which it did a moment ago, and not from the stage before it,
 * which it left long ago. The debug containers are not drawn: they are made after the Pod has started.
 */
export function startupOf(pod: PodDetail, now: number): StartupModel | undefined {
  const facts = factsOf(pod);
  if (facts === undefined) {
    return undefined;
  }

  const { created, moment, scheduled, initialized, ready, over } = facts;
  const runs = KINDS.map((kind) => containersOf(pod, kind).map(({ spec, status }) => ({ kind, name: spec.name, status, run: runOf(status, moment), before: beforeOf(status, moment) })));
  const known = [
    created,
    ...runs.flat().flatMap(({ run, before }) => [
      ...(run === undefined ? [] : [run.start, ...(run.end === undefined ? [] : [run.end])]),
      ...(before === undefined ? [] : [before.end, ...(before.run === undefined ? [] : [before.run.start])]),
    ]),
    ...(pod.status.conditions ?? []).flatMap((condition) => moment(condition.lastTransitionTime) ?? []),
  ];
  // The moment is the browser's and the times are the kubelet's: where the first is behind the second, the axis reaches the last thing the Pod did, so that nothing is drawn past its end.
  const latest = Math.max(...known);
  const end = Math.max(created + 1_000, ready ?? (over ? latest : Math.max(now, latest)));
  const seconds = (at: number): number => Math.max(0, (at - created) / 1_000);
  const { unit, size } = unitOf(seconds(end));
  const place = (at: number): number => seconds(at) / size;
  const words = (at: number): string => formatElapsed(seconds(at));

  const phase = pod.status.phase ?? 'Ended';
  const moments: TimelineMark[] = [
    ...(scheduled === undefined ? [] : [{ at: place(scheduled), label: `PodScheduled ${words(scheduled)}`, icon: 'calendar-clock' as const }]),
    ...(initialized === undefined ? [] : [{ at: place(initialized), label: `Initialized ${words(initialized)}`, icon: 'check' as const }]),
    ...(ready === undefined ? [] : [{ at: place(ready), label: `Ready ${words(ready)}`, icon: 'circle-check' as const, tone: 'success' as const }]),
  ];
  const podTone = ready !== undefined || phase === 'Succeeded' ? ('success' as const) : phase === 'Failed' ? ('error' as const) : undefined;
  const rows: TimelineRow[] = [
    {
      id: 'pod',
      label: 'Pod',
      spans: [{ from: 0, to: place(end), shape: 'bracket', label: ready !== undefined ? 'Starting' : over ? phase : 'Not ready', ...(podTone === undefined ? {} : { tone: podTone }) }],
      marks: moments,
      value: words(end),
    },
  ];

  // The stage the next container could begin at: the Pod was scheduled; an init container that has run moves it to its end, or to its start where it goes on (a sidecar); once the init containers are done, the Pod is initialized.
  let stage = scheduled ?? created;
  for (const group of runs) {
    for (const { kind, name, status, run, before } of group) {
      const from = kind === 'regular' ? Math.max(stage, initialized ?? created) : stage;
      let spans: readonly TimelineSpan[] = [];
      let value: string | undefined;
      if (run === undefined) {
        // One that ended with times that are no times is not one that waits. One that ran before waits from where that run ended: the run is drawn before the stripes.
        if (status?.state?.terminated === undefined) {
          const reason = status?.state?.waiting?.reason;
          const since = Math.max(from, before?.end ?? from);
          spans = [
            ...(before?.run === undefined ? [] : [endedSpan(status?.lastState?.terminated, before.run, place)]),
            ...(since < end ? [{ from: place(since), to: place(end), shape: 'hatch' as const, label: reason === undefined || reason === '' ? 'Waiting' : `Waiting, ${reason}` }] : []),
          ];
          value = before?.run === undefined ? undefined : took(before.run);
        }
      } else if (run.end === undefined) {
        spans = [{ from: place(run.start), to: place(end), open: true, label: `Running from ${words(run.start)}` }];
      } else {
        spans = [endedSpan(status?.state?.terminated, run, place)];
        value = took(run);
      }

      rows.push({ id: entryIdOf(kind, name), label: name, ...(spans.length === 0 ? {} : { spans }), ...(value === undefined ? {} : { value }) });
      if (kind === 'init' && run !== undefined) {
        stage = Math.max(stage, run.end ?? run.start);
      }
    }
  }

  const live = ready === undefined && !over;
  return { unit, domain: [0, place(end)], rows, ...(live ? { now: { ...nowMark(seconds(end)), at: place(end) } } : {}) };
}
