import type { Problem } from '../../kinds/detail/problemSection';
import type { ContainerStatusDetail, PodDetail } from '../data/object';

// What is wrong with a Pod, from its status. A container that keeps stopping is told the same way while it waits to start again and while it briefly runs, so that the page does not change shape with every turn.

/** A container that restarted this often, the last time this recently, is still in its loop though it runs now. */
const LOOP_RESTARTS = 3;
const LOOP_MS = 600_000;
/** Waiting words that are the ordinary way to a running container. */
const ORDINARY = new Set(['ContainerCreating', 'PodInitializing']);

export type PodProblems = {
  readonly problems: readonly Problem[];
  /** The container whose log says why it stopped. */
  readonly crashed?: string | undefined;
  /** No container of the Pod runs as it should: there is no usage to measure. */
  readonly idle: boolean;
};

const lastLine = (text: string): string | undefined => text.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1);

function containerProblem(status: ContainerStatusDetail, now: number): { readonly problem: Problem; readonly crashed: boolean } | undefined {
  const { name = '', state, lastState, ready, restartCount = 0 } = status;
  const waiting = state?.waiting?.reason !== undefined && !ORDINARY.has(state.waiting.reason) ? state.waiting : undefined;
  const ended = state?.terminated !== undefined && state.terminated.exitCode !== 0 ? state.terminated : undefined;
  const before = lastState?.terminated !== undefined && lastState.terminated.exitCode !== 0 && restartCount > 0 ? lastState.terminated : undefined;
  const looping = before !== undefined && (ready !== true || (restartCount >= LOOP_RESTARTS && now - Date.parse(before.finishedAt ?? '') < LOOP_MS));
  if (waiting === undefined && ended === undefined && !looping) {
    return undefined;
  }

  const stopped = ended ?? before;
  const word = waiting?.reason ?? (restartCount >= LOOP_RESTARTS ? 'CrashLoopBackOff' : stopped?.reason ?? 'Error');
  const note = stopped?.message || waiting?.message || undefined;
  const detail = note === undefined ? undefined : lastLine(note);
  const figures = [
    stopped?.exitCode === undefined ? undefined : `Exit ${String(stopped.exitCode)}`,
    restartCount === 0 ? undefined : `${restartCount.toLocaleString('en-US')} ${restartCount === 1 ? 'restart' : 'restarts'}`,
  ].filter((figure) => figure !== undefined);
  return {
    problem: { key: name, word, role: 'error', subject: name, ...(detail === undefined ? {} : { detail }), ...(figures.length === 0 ? {} : { meta: figures.join(' · ') }), ...(note === undefined ? {} : { note }) },
    crashed: stopped !== undefined,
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

  const found = [...initContainerStatuses, ...containerStatuses].flatMap((status) => containerProblem(status, now) ?? []);
  const failing = new Set(found.map(({ problem }) => problem.key));
  const crashed = found.find((each) => each.crashed)?.problem.key;
  const over = phase === 'Pending' || phase === 'Succeeded' || phase === 'Failed';
  const none = containerStatuses.length > 0 && containerStatuses.every(({ name = '', state }) => failing.has(name) || state?.running === undefined);
  return { problems: [...whole, ...found.map(({ problem }) => problem)], ...(crashed === undefined ? {} : { crashed }), idle: over || none };
}
