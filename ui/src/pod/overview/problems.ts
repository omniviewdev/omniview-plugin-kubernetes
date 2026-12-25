import type { Problem } from '../../kinds/detail/problemSection';
import type { ContainerStatusDetail, PodDetail } from '../data/object';

// What is wrong with a Pod, from its status. A container that keeps stopping is told the same way while it waits to start again and while it briefly runs, so that the page does not change shape with every turn.

/** A container that restarted this often, the last time this recently, is still in its loop though it runs now. */
const LOOP_RESTARTS = 3;
const LOOP_MS = 600_000;
/** How long a container may take to be ready, or to be made, before that is worth saying. */
const LATE_MS = 60_000;
/** Waiting words that are the ordinary way to a running container. */
const ORDINARY = new Set(['ContainerCreating', 'PodInitializing']);
/** The checks that say of a Pod what a word here says. */
const CHECKS: Readonly<Record<string, readonly string[]>> = {
  CrashLoopBackOff: ['kubernetes/pod.crash-loop'],
  Error: ['kubernetes/pod.crash-loop'],
  OOMKilled: ['kubernetes/pod.oom-killed', 'kubernetes/pod.crash-loop'],
  ImagePullBackOff: ['kubernetes/pod.image-pull'],
  ErrImagePull: ['kubernetes/pod.image-pull'],
  CreateContainerConfigError: ['kubernetes/pod.container-config'],
  CreateContainerError: ['kubernetes/pod.container-config'],
  'Not scheduled': ['kubernetes/pod.unschedulable'],
};

export type PodProblems = {
  readonly problems: readonly Problem[];
  /** The container whose log says why it stopped. */
  readonly crashed?: string | undefined;
  /** No container of the Pod runs as it should: there is no usage to measure. */
  readonly idle: boolean;
  /** The checks whose findings the problems already say. */
  readonly covers?: readonly string[] | undefined;
  /** A container that is late in being made: only the cluster's events say why. */
  readonly making?: { readonly word: string; readonly subject: string } | undefined;
};

const lastLine = (text: string): string | undefined => text.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1);

/** Whether a time is that long past. One that is not said is. */
const past = (time: string | undefined, ms: number, now: number): boolean => time === undefined || !(now - Date.parse(time) < ms);

type Found = {
  readonly problem: Problem;
  readonly crashed: boolean;
  /** The container does not run as it should: what only is not ready does. */
  readonly down: boolean;
};

const restarted = (count: number): string | undefined => (count === 0 ? undefined : `${count.toLocaleString('en-US')} ${count === 1 ? 'restart' : 'restarts'}`);

/** `serves` says the container is one that should be ready while it runs: an init container that is no sidecar is not. */
function containerProblem(status: ContainerStatusDetail, serves: boolean, now: number): Found | undefined {
  const { name = '', state, lastState, ready, restartCount = 0 } = status;
  // It ran to its end: whatever failed before that is over.
  if (state?.terminated?.exitCode === 0) {
    return undefined;
  }

  const waiting = state?.waiting?.reason !== undefined && !ORDINARY.has(state.waiting.reason) ? state.waiting : undefined;
  const ended = state?.terminated;
  const before = lastState?.terminated !== undefined && lastState.terminated.exitCode !== 0 && restartCount > 0 ? lastState.terminated : undefined;
  const looping = before !== undefined && now - Date.parse(before.finishedAt ?? '') < LOOP_MS && (ready !== true || restartCount >= LOOP_RESTARTS);
  if (waiting === undefined && ended === undefined && !looping) {
    if (!serves || ready === true || state?.running === undefined || !past(state.running.startedAt, LATE_MS, now)) {
      return undefined;
    }

    const meta = restarted(restartCount);
    return { problem: { key: name, word: 'Not ready', role: 'attention', subject: name, ...(meta === undefined ? {} : { meta }) }, crashed: false, down: false };
  }

  const stopped = ended ?? before;
  // Killed for its memory is the cause, which the back-off that follows would hide.
  const killed = stopped?.reason === 'OOMKilled' && (waiting === undefined || waiting.reason === 'CrashLoopBackOff');
  const word = killed ? 'OOMKilled' : waiting?.reason ?? (restartCount >= LOOP_RESTARTS ? 'CrashLoopBackOff' : stopped?.reason ?? 'Error');
  // The message of a back-off says only that the kubelet waits.
  const note = stopped?.message || (waiting?.reason === 'CrashLoopBackOff' ? undefined : waiting?.message) || undefined;
  const detail = note === undefined ? undefined : lastLine(note);
  const figures = [stopped?.exitCode === undefined ? undefined : `Exit ${String(stopped.exitCode)}`, restarted(restartCount)].filter((figure) => figure !== undefined);
  return {
    problem: { key: name, word, role: 'error', subject: name, ...(detail === undefined ? {} : { detail }), ...(figures.length === 0 ? {} : { meta: figures.join(' · ') }), ...(note === undefined ? {} : { note }) },
    crashed: stopped !== undefined,
    down: true,
  };
}

export function podProblems(pod: PodDetail, now = Date.now()): PodProblems {
  const { phase, reason, message, conditions, containerStatuses = [], initContainerStatuses = [] } = pod.status;
  const whole: Problem[] = [];
  const unscheduled = conditions?.find((condition) => condition.type === 'PodScheduled' && condition.status === 'False' && condition.reason === 'Unschedulable');
  if (unscheduled !== undefined) {
    whole.push({ key: 'scheduled', word: 'Not scheduled', role: 'attention', subject: 'Pod', ...(unscheduled.message === undefined ? {} : { detail: unscheduled.message, note: unscheduled.message }) });
  }

  if (reason !== undefined && reason !== '') {
    whole.push({ key: 'pod', word: reason, role: 'error', subject: 'Pod', ...(message === undefined ? {} : { detail: message, note: message }) });
  }

  // A Pod on its way out is ready of nothing, and that is no fault.
  const leaving = pod.metadata.deletionTimestamp !== undefined;
  const sidecars = new Set(pod.spec.initContainers?.flatMap(({ name, restartPolicy }) => (restartPolicy === 'Always' ? [name] : [])));
  const found = [
    ...initContainerStatuses.flatMap((status) => containerProblem(status, !leaving && sidecars.has(status.name ?? ''), now) ?? []),
    ...containerStatuses.flatMap((status) => containerProblem(status, !leaving, now) ?? []),
  ];
  const down = new Set(found.flatMap((each) => (each.down ? [each.problem.key] : [])));
  const crashed = found.find((each) => each.crashed)?.problem.key;
  const over = phase === 'Pending' || phase === 'Succeeded' || phase === 'Failed';
  const none = containerStatuses.length > 0 && containerStatuses.every(({ name = '', state }) => down.has(name) || state?.running === undefined);
  const problems = [...whole, ...found.map(({ problem }) => problem)];
  const covers = [...new Set(problems.flatMap(({ word }) => (Object.hasOwn(CHECKS, word) ? CHECKS[word] : [])))];
  const unmade = problems.length === 0 && phase === 'Pending' && pod.metadata.creationTimestamp !== undefined && past(pod.metadata.creationTimestamp, LATE_MS, now)
    ? [...initContainerStatuses, ...containerStatuses].find(({ state }) => ORDINARY.has(state?.waiting?.reason ?? ''))
    : undefined;
  return {
    problems,
    ...(crashed === undefined ? {} : { crashed }),
    idle: over || none,
    ...(covers.length === 0 ? {} : { covers }),
    ...(unmade === undefined ? {} : { making: { word: unmade.state!.waiting!.reason!, subject: unmade.name ?? '' } }),
  };
}
