import type { Problem } from '../../kinds/detail/problemSection';
import type { ContainerStatusDetail, PodDetail } from '../data/object';
import type { ContainerSpec } from '../../podspec/object';
import { coveredText } from '../../podspec/command';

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
  'Not ready': ['kubernetes/pod.not-ready'],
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
  /** When the same Pod is to be looked at again: a rule that waits on the time comes due then. */
  readonly due?: number | undefined;
};

const lastLine = (text: string): string | undefined => text.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1);

/** The members of a structured log line that say what happened, and those that say why. */
const SAID = ['msg', 'message'];
const WHY = ['error', 'err'];

/** A text of a JSON line whose `&` may stand as itself there: covered while it is escaped, as any other end of a credential is. Undefined where the mask took part of an escaped character. */
function coveredIn(value: string): string | undefined {
  const written = JSON.stringify(value).replaceAll('&', String.raw`\u0026`);
  try {
    return JSON.parse(`"${coveredText(written.slice(1, -1))}"`) as string;
  } catch {
    return undefined;
  }
}

const textIn = (from: Readonly<Record<string, unknown>>, names: readonly string[]): string | undefined => {
  const text = names.map((name) => from[name]).find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return text === undefined ? undefined : coveredIn(text);
};

/** What a line of JSON says, with why where it says that too. Any other text says itself. */
export function saidIn(line: string): string {
  if (!line.trimStart().startsWith('{')) {
    return line;
  }

  let read: Readonly<Record<string, unknown>>;
  try {
    // Covered as it is written: a credential goes on over a character that stands there as `\u0027`, and would end at it once it is read.
    read = JSON.parse(coveredText(line)) as Readonly<Record<string, unknown>>;
  } catch {
    return line;
  }

  const said = textIn(read, SAID);
  const cause = WHY.map((name) => read[name]).find((value) => typeof value === 'object' && value !== null);
  const why = textIn(read, WHY) ?? (cause === undefined ? undefined : textIn(cause as Readonly<Record<string, unknown>>, SAID));
  if (said === undefined) {
    return why ?? line;
  }

  // No colon: what follows one after the name of a credential is covered as its value.
  return why === undefined || said.includes(why) ? said : `${said} \u00b7 ${why}`;
}

/** Notes a moment at which a rule that waits on the time comes due. */
type Due = (at: number) => void;

/** Whether a time is that long past; where it is not yet, when it will be is noted. A time that is not said is past. */
function past(time: string | undefined, ms: number, now: number, due: Due): boolean {
  const at = Date.parse(time ?? '') + ms;
  if (now < at) {
    due(at);
    return false;
  }

  return true;
}

type Found = {
  readonly problem: Problem;
  readonly crashed: boolean;
  /** The container does not run as it should: what only is not ready does. */
  readonly down: boolean;
};

const restarted = (count: number): string | undefined => (count === 0 ? undefined : `${count.toLocaleString('en-US')} ${count === 1 ? 'restart' : 'restarts'}`);

/** Whether the kubelet starts a container again after it ended with `exit`: a restart rule of it matches the code, or its policy says so, its own or else `policy`. */
function startsAgain(spec: ContainerSpec | undefined, policy: string | undefined, exit: number): boolean {
  const ruled = spec?.restartPolicyRules.some(({ exitCodes }) => exitCodes?.operator === (exitCodes?.values.includes(exit) ? 'In' : 'NotIn'));
  const own = spec?.restartPolicy ?? policy ?? 'Always';
  return ruled === true || own === 'Always' || (own === 'OnFailure' && exit !== 0);
}

/** `serves` says the container is one that should be ready while it runs: an init container that is no sidecar is not. `again` says whether it is started again after it ended with an exit code. */
function containerProblem(status: ContainerStatusDetail, serves: boolean, again: (exit: number) => boolean, now: number, due: Due): Found | undefined {
  const { name = '', state, lastState, ready, restartCount = 0 } = status;
  // An end with 0 is a fault only of a container that is started again, and often enough for a loop. Else it ran to its end, and whatever failed before that is over.
  const fault = (end: { readonly exitCode?: number }): boolean => end.exitCode !== 0 || (again(0) && restartCount >= LOOP_RESTARTS);
  if (state?.terminated !== undefined && !fault(state.terminated)) {
    return undefined;
  }

  const waiting = state?.waiting?.reason !== undefined && !ORDINARY.has(state.waiting.reason) ? state.waiting : undefined;
  const ended = state?.terminated;
  const before = lastState?.terminated !== undefined && fault(lastState.terminated) && restartCount > 0 ? lastState.terminated : undefined;
  // The kubelet can leave out the run before: a container that runs and was often started again is then counted from the start of this run.
  const since = before?.finishedAt ?? (lastState?.terminated === undefined && restartCount >= LOOP_RESTARTS ? state?.running?.startedAt : undefined);
  const loopEnds = Date.parse(since ?? '') + LOOP_MS;
  const looping = now < loopEnds && (ready !== true || restartCount >= LOOP_RESTARTS);
  // While it runs, only the time says that it is still in its loop.
  if (looping && waiting === undefined && ended === undefined) {
    due(loopEnds);
  }

  if (waiting === undefined && ended === undefined && !looping) {
    if (!serves || ready === true || state?.running === undefined || !past(state.running.startedAt, LATE_MS, now, due)) {
      return undefined;
    }

    const meta = restarted(restartCount);
    return { problem: { key: name, word: 'Not ready', role: 'attention', subject: name, ...(meta === undefined ? {} : { meta }) }, crashed: false, down: false };
  }

  const stopped = ended ?? before;
  // Killed for its memory is the cause, which the back-off that follows would hide.
  const killed = stopped?.reason === 'OOMKilled' && (waiting === undefined || waiting.reason === 'CrashLoopBackOff');
  // One that ended for good is in no loop, however often it was started before.
  const forGood = ended !== undefined && !again(ended.exitCode ?? 0);
  const word = killed ? 'OOMKilled' : waiting?.reason ?? (restartCount >= LOOP_RESTARTS && !forGood ? 'CrashLoopBackOff' : stopped?.reason ?? 'Error');
  // The message of a back-off says only that the kubelet waits.
  const note = stopped?.message || (waiting?.reason === 'CrashLoopBackOff' ? undefined : waiting?.message) || undefined;
  const whole = note === undefined ? undefined : saidIn(note);
  const last = note === undefined ? undefined : lastLine(note);
  const detail = whole !== note ? whole : last === undefined ? undefined : saidIn(last);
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

  const moments: number[] = [];
  const due: Due = (at) => {
    moments.push(at);
  };
  // A Pod on its way out is ready of nothing, and that is no fault.
  const leaving = pod.metadata.deletionTimestamp !== undefined;
  const sidecars = new Set(pod.spec.initContainers?.flatMap(({ name, restartPolicy }) => (restartPolicy === 'Always' ? [name] : [])));
  const { restartPolicy } = pod.spec;
  const specOf = (specs: readonly ContainerSpec[] | undefined, name: string | undefined): ContainerSpec | undefined => specs?.find((spec) => spec.name === name);
  // No container of a Pod that is over, or on its way out, is started again.
  const going = !leaving && phase !== 'Succeeded' && phase !== 'Failed';
  const regularAgain = (name: string | undefined) => (exit: number) => going && startsAgain(specOf(pod.spec.containers, name), restartPolicy, exit);
  // A sidecar runs while a regular container is still to end; another init container runs to its end once, unless it fails or a rule of it says otherwise.
  const toEnd = going && (containerStatuses.length === 0 || containerStatuses.some(({ name, state }) => state?.terminated === undefined || regularAgain(name)(state.terminated.exitCode ?? 0)));
  const found = [
    ...initContainerStatuses.flatMap((status) => {
      const sidecar = sidecars.has(status.name ?? '');
      // A sidecar that is stopped because the others ended has no fault, with whatever code it went.
      if (sidecar && !toEnd && status.state?.terminated !== undefined) {
        return [];
      }

      const again = sidecar ? () => toEnd : (exit: number) => going && startsAgain(specOf(pod.spec.initContainers, status.name), restartPolicy === 'Never' ? 'Never' : 'OnFailure', exit);
      return containerProblem(status, !leaving && sidecar, again, now, due) ?? [];
    }),
    ...containerStatuses.flatMap((status) => containerProblem(status, !leaving, regularAgain(status.name), now, due) ?? []),
  ];
  const down = new Set(found.flatMap((each) => (each.down ? [each.problem.key] : [])));
  const crashed = found.find((each) => each.crashed)?.problem.key;
  const over = phase === 'Pending' || phase === 'Succeeded' || phase === 'Failed';
  const none = containerStatuses.length > 0 && containerStatuses.every(({ name = '', state }) => down.has(name) || state?.running === undefined);
  const problems = [...whole, ...found.map(({ problem }) => problem)];
  const failed = phase === 'Failed' && problems.length > 0 ? ['kubernetes/pod.failed'] : [];
  const covers = [...new Set([...failed, ...problems.flatMap(({ word }) => (Object.hasOwn(CHECKS, word) ? CHECKS[word] : []))])];
  const creating = problems.length === 0 && phase === 'Pending' && pod.metadata.creationTimestamp !== undefined
    ? [...initContainerStatuses, ...containerStatuses].find(({ state }) => ORDINARY.has(state?.waiting?.reason ?? ''))
    : undefined;
  const unmade = creating !== undefined && past(pod.metadata.creationTimestamp, LATE_MS, now, due) ? creating : undefined;
  return {
    problems,
    ...(crashed === undefined ? {} : { crashed }),
    idle: over || none,
    ...(covers.length === 0 ? {} : { covers }),
    ...(unmade === undefined ? {} : { making: { word: unmade.state!.waiting!.reason!, subject: unmade.name ?? '' } }),
    ...(moments.length === 0 ? {} : { due: Math.min(...moments) }),
  };
}

/** The checks that the page's problems say: of a container that is being made only where the cluster's events said why, which is what the page then shows. */
export const coveredChecks = (found: PodProblems | undefined, making: Problem | undefined): readonly string[] | undefined =>
  making === undefined ? found?.covers : [...(found?.covers ?? []), 'kubernetes/pod.stuck-creating'];

/** The problems as of now, and no earlier than a moment that was waited for, which a timer may reach a little early by the clock. */
export const problemsNow = (pod: PodDetail, waited: number): PodProblems => podProblems(pod, Math.max(waited, Date.now()));
