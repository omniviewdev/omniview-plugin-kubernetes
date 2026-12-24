import type { ContainerStatusDetail, PodDetail } from '../data/object';
import { containersOf, containerStateOf } from '../overview/model';

/** The kinds a shell opens in: a regular container, and a debug (ephemeral) one that runs. */
export type ShellKind = 'regular' | 'ephemeral';

/** The name selects a container; its observed ID and restart count fence reuse. None become contributor input. */
export type RunningContainer = {
  readonly container: string;
  readonly containerID: string;
  readonly containerRestart: string;
};

/** Pair the spec containers accepted by this plugin's exec handler with their actual, running incarnations. */
export function runningContainers(pod: PodDetail, kind: ShellKind = 'regular'): readonly RunningContainer[] {
  const listed = containersOf(pod, kind);
  if (pod.status.phase !== 'Running' || pod.metadata.deletionTimestamp)
    return [];
  return listed.flatMap(({ spec: { name }, status }) => {
    const id = status?.containerID;
    const restart = status?.restartCount;
    return name &&
      status?.state?.running &&
      id &&
      id.length <= 256 &&
      restart !== undefined &&
      Number.isSafeInteger(restart) &&
      restart >= 0
      ? [{ container: name, containerID: id, containerRestart: String(restart) }]
      : [];
  });
}

/** A container of the spec as the Shell menu lists it. */
export type ShellContainer = {
  readonly container: string;
  /** The word the Pod page's Containers table says of its state (`Running`, `ImagePullBackOff`, `Completed`): absent when its status says none. */
  readonly state: string | undefined;
  /** The live incarnation a shell opens in: absent when `runningContainers` does not accept the container. */
  readonly target: RunningContainer | undefined;
  /** Why no shell opens in it: a sentence with no full stop, because the Menu joins it with the state by "; ". Absent when one does. */
  readonly reason: string | undefined;
};

const NEEDS_RUNNING = 'A shell needs a running container';
const reasonOf = (reason: string | undefined): string => (reason === undefined || reason === '' ? '' : ` (${reason})`);

/** Why no shell opens in a container that `runningContainers` does not accept, from what its status says. */
function noShell({ state }: ContainerStatusDetail = {}): string {
  if (state?.waiting !== undefined) {
    return `${NEEDS_RUNNING}; this one is waiting${reasonOf(state.waiting.reason)}`;
  }

  if (state?.terminated !== undefined) {
    return `${NEEDS_RUNNING}; this one has terminated${reasonOf(state.terminated.reason)}`;
  }

  // It says it runs, and `runningContainers` could not pair it with an instance (an ID or a restart count that cannot fence reuse).
  return state?.running === undefined ? `${NEEDS_RUNNING}; this one has not started` : 'A shell needs a verified running container; this one is not verified yet';
}

/**
 * The containers of one kind in the spec's order, each with what a shell can do in it now. The Shell menu lists every regular one and not only the running ones, so a container that is waiting or has finished is seen,
 * disabled, with its state and the reason; of the debug containers it lists those that accept a shell. `runningContainers` alone decides which do. Init containers are not listed: the exec backend refuses them (`pkg/plugin/exec/native_command.go`).
 */
export function shellContainers(pod: PodDetail, kind: ShellKind = 'regular'): readonly ShellContainer[] {
  const running = new Map(runningContainers(pod, kind).map((target) => [target.container, target]));
  return containersOf(pod, kind).flatMap(({ spec: { name }, status }) => {
    const target = running.get(name);
    if (name === '' || (kind === 'ephemeral' && target === undefined)) {
      return [];
    }

    return [{ container: name, state: containerStateOf(status?.state, pod.status.phase)?.word, target, reason: target === undefined ? noShell(status) : undefined }];
  });
}
