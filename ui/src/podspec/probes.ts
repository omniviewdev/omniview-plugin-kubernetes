import type { IconName, TimelineMark, TimelineRow, TimelineSpan } from '@omniviewdev/kit';

import type { ContainerPort, ContainerSpec, PodSpecDetail, Probe, ProbeAction } from './object';

// The probes and the hooks of a container as rows on three timelines, Start, Run and Stop, each on its own axis in seconds: what the kubelet does and when, from the numbers of the spec and the platform's defaults, and nothing else. A row
// says the handler, a wait before the first check, a check at each period, the window of checks that ends in what the kubelet does (kills the container, restarts it, takes it out of service), and how long that window is. Pure and time-free.

export type LifecycleModel = {
  readonly id: 'start' | 'run' | 'stop';
  readonly label: 'Start' | 'Run' | 'Stop';
  /** Seconds, from zero. */
  readonly domain: readonly [number, number];
  readonly rows: readonly TimelineRow[];
  /** A line at the moment, while the container has not started. */
  readonly now?: TimelineMark;
};

/** The numbers the platform gives a probe that states none, and the grace period of a Pod that states none. */
const DEFAULT_PERIOD = 10;
const DEFAULT_FAILURES = 3;
const DEFAULT_GRACE = 30;

/** The shortest axis of a Start that has only a hook, which has no length of its own to draw. */
const HOOK_AXIS = 10;

/** A span of seconds in words: `45 s`, `1 min`, `2 min 40 s`, `1 h 5 min`. */
export function spanText(seconds: number): string {
  const whole = Math.round(seconds);
  if (whole >= 3600) {
    const minutes = Math.floor((whole % 3600) / 60);
    return `${String(Math.floor(whole / 3600))} h${minutes === 0 ? '' : ` ${String(minutes)} min`}`;
  }

  if (whole >= 60) {
    const rest = whole % 60;
    return `${String(Math.floor(whole / 60))} min${rest === 0 ? '' : ` ${String(rest)} s`}`;
  }

  return `${String(whole)} s`;
}

/** The handler of a probe or a hook in one short phrase: what it asks, of which port, and the number a named port stands for. */
export function actionText(action: ProbeAction, ports: readonly ContainerPort[]): string {
  const at = (port: number | string | undefined): string => {
    if (typeof port === 'number') {
      return `:${String(port)}`;
    }

    if (typeof port === 'string') {
      const declared = ports.find((candidate) => candidate.name === port)?.containerPort;
      return declared === undefined ? `:${port}` : `:${port} ${String(declared)}`;
    }

    return '';
  };

  switch (action.kind) {
    case 'httpGet':
      return `${action.scheme === 'HTTPS' ? 'HTTPS' : 'GET'} ${action.host ?? ''}${at(action.port)} ${action.path ?? '/'}`;
    case 'tcpSocket':
      return `TCP ${action.host ?? ''}${at(action.port)}`;
    case 'grpc':
      return `gRPC ${at(action.port)}${action.service === undefined || action.service === '' ? '' : ` ${action.service}`}`;
    case 'exec':
      return ['exec', ...action.command].join(' ');
    case 'sleep':
      return action.seconds === undefined ? 'sleep' : `sleep ${spanText(action.seconds)}`;
  }
}

// --- a probe ----------------------------------------------------------------------------------------------------------------------------------------------------------

/** What the kubelet does when the window of checks of a probe has failed. */
type Outcome = { readonly label: string; readonly icon: IconName; readonly tone: 'error' | 'warning' };

const KILLS: Outcome = { label: 'Container killed', icon: 'close', tone: 'error' };
const RESTARTS: Outcome = { label: 'Container restarted', icon: 'rotate-cw', tone: 'error' };
const OUT_OF_SERVICE: Outcome = { label: 'Out of service', icon: 'circle-minus', tone: 'warning' };

type Numbers = { readonly delay: number; readonly period: number; readonly failures: number; readonly window: number };

function numbersOf(probe: Probe): Numbers {
  const period = probe.periodSeconds ?? DEFAULT_PERIOD;
  const failures = probe.failureThreshold ?? DEFAULT_FAILURES;
  return { delay: probe.initialDelaySeconds ?? 0, period, failures, window: period * failures };
}

/** The row of one probe: a wait, a window of checks that ends in the outcome, a check at each period. The startup probe's checks stop with its window; the others go on to the end of the axis. */
function probeRow(id: string, label: string, probe: Probe, ports: readonly ContainerPort[], outcome: Outcome, startup: boolean): TimelineRow | undefined {
  if (probe.action === undefined) {
    return undefined;
  }

  const { delay, period, failures, window } = numbersOf(probe);
  const spans: TimelineSpan[] = [
    ...(delay > 0 ? [{ from: 0, to: delay, label: `Initial delay ${spanText(delay)}`, shape: 'hatch' as const }] : []),
    { from: delay, to: delay + window, label: `Fails after ${String(failures)} ${failures === 1 ? 'check' : 'checks'}, ${spanText(window)}`, shape: 'bracket', tone: 'warning' },
  ];
  const grace = probe.terminationGracePeriodSeconds;
  return {
    id,
    label,
    meta: actionText(probe.action, ports),
    spans,
    cadence: { from: delay, every: period, ...(startup ? { until: delay + window } : {}), label: `Every ${spanText(period)}` },
    marks: [{ at: delay + window, label: grace === undefined ? outcome.label : `${outcome.label}, grace ${spanText(grace)}`, icon: outcome.icon, tone: outcome.tone }],
    value: spanText(startup ? delay + window : window),
  };
}

/** The row of a hook: a sleep has a length and is a bar; any other handler is one that has none the spec states, so it is a mark where it starts, named for the hook. */
function hookRow(id: string, label: string, action: ProbeAction, ports: readonly ContainerPort[]): TimelineRow {
  const meta = actionText(action, ports);
  if (action.kind === 'sleep' && action.seconds !== undefined) {
    return { id, label, meta, spans: [{ from: 0, to: action.seconds, label: `Sleeps ${spanText(action.seconds)}` }], value: spanText(action.seconds) };
  }

  return { id, label, meta, marks: [{ at: 0, label }] };
}

// --- the three timelines ----------------------------------------------------------------------------------------------------------------------------------------------

function startOf(container: ContainerSpec, since: number | undefined): LifecycleModel | undefined {
  const { startupProbe, lifecycle } = container;
  const hook = lifecycle?.postStart === undefined ? undefined : hookRow('postStart', 'postStart', lifecycle.postStart, container.ports);
  const startup = startupProbe === undefined ? undefined : probeRow('startup', 'Startup', startupProbe, container.ports, KILLS, true);
  const rows = [hook, startup].filter((row): row is TimelineRow => row !== undefined);
  if (rows.length === 0) {
    return undefined;
  }

  // The axis is as long as the startup probe's budget; a hook alone has none, and sleeps for as long as it says.
  let end = HOOK_AXIS;
  if (startupProbe?.action !== undefined) {
    const { delay, window } = numbersOf(startupProbe);
    end = delay + window;
  } else if (lifecycle?.postStart?.kind === 'sleep') {
    end = Math.max(end, lifecycle.postStart.seconds ?? 0);
  }

  return { id: 'start', label: 'Start', domain: [0, Math.max(end, 1)], rows, ...(since === undefined ? {} : { now: { at: since, label: 'Now', tone: 'info' as const } }) };
}

/** What the kubelet does when the liveness probe fails: it kills the container, and the Pod's restart policy (the container's own, where it has one) decides whether a new one is made. A Pod that never restarts leaves it killed. */
function runOf(container: ContainerSpec, spec: PodSpecDetail): LifecycleModel | undefined {
  const liveness = (container.restartPolicy ?? spec.restartPolicy) === 'Never' ? KILLS : RESTARTS;
  const probes: ReadonlyArray<readonly [Probe | undefined, string, string, Outcome]> = [
    [container.livenessProbe, 'liveness', 'Liveness', liveness],
    [container.readinessProbe, 'readiness', 'Readiness', OUT_OF_SERVICE],
  ];
  const rows: TimelineRow[] = [];
  let end = 0;
  for (const [probe, id, label, outcome] of probes) {
    const row = probe === undefined ? undefined : probeRow(id, label, probe, container.ports, outcome, false);
    if (row !== undefined && probe !== undefined) {
      const { delay, period, failures } = numbersOf(probe);
      // The axis reaches past the window, so that the checks go on beyond what they end in.
      end = Math.max(end, delay + period * (failures + 2));
      rows.push(row);
    }
  }

  return rows.length === 0 ? undefined : { id: 'run', label: 'Run', domain: [0, Math.max(end, 1)], rows };
}

/** The signal a container is stopped with when its spec names none. It is not drawn as a thing to say: every container has it. */
const DEFAULT_SIGNAL = 'SIGTERM';

/**
 * The grace period: the countdown begins before the hook runs, the hook has to end before the signal is sent, and the container is killed when the countdown ends. The kubelet runs no hook for a Pod that is given no time. The signal is the one the spec names,
 * else the one the Pod's status says (the image's own: nginx stops on SIGQUIT); a template, and a cluster that does not report it, say none, and the row names none.
 */
function stopOf(container: ContainerSpec, spec: PodSpecDetail, reported: string | undefined): LifecycleModel | undefined {
  const { stopSignal } = container.lifecycle ?? {};
  const grace = spec.terminationGracePeriodSeconds;
  const seconds = grace ?? DEFAULT_GRACE;
  const hook = seconds > 0 ? container.lifecycle?.preStop : undefined;
  const signal = stopSignal ?? reported;
  if (hook === undefined && stopSignal === undefined && (reported === undefined || reported === DEFAULT_SIGNAL) && seconds === DEFAULT_GRACE) {
    return undefined;
  }

  // The signal goes out when the hook ends: at once with no hook, when a hook that sleeps wakes, and at a moment nobody knows for any other hook, which gets no mark. It never goes out after the kill.
  const sleeps = hook?.kind === 'sleep' ? hook.seconds : undefined;
  const signalAt = hook === undefined ? 0 : sleeps === undefined ? undefined : Math.min(sleeps, seconds);
  const rows: TimelineRow[] = [
    ...(hook === undefined ? [] : [hookRow('preStop', 'preStop', hook, container.ports)]),
    {
      id: 'grace',
      label: 'Grace',
      ...(signal === undefined ? {} : { meta: signal }),
      spans: [{ from: 0, to: seconds, label: `Grace period ${spanText(seconds)}`, shape: 'bracket' }],
      marks: [...(signalAt === undefined ? [] : [{ at: signalAt, label: signal ?? 'Stop signal' }]), { at: seconds, label: 'SIGKILL', icon: 'close' as const, tone: 'error' as const }],
      value: spanText(seconds),
    },
  ];
  return { id: 'stop', label: 'Stop', domain: [0, Math.max(seconds, 1)], rows };
}

/**
 * What a container does when it starts, runs and stops, as the timelines that have something to say: the hook that runs when it is made and the startup probe, the liveness and the readiness probes, the hook that runs before the signal
 * and the grace period it is given. A container with no probe, no hook and the default grace period has none. `sinceCreated` is the seconds since a container that has not started was made, which draws a line at the moment on Start. `stopSignal` is
 * the signal the Pod's status reports for the container.
 */
export function lifecycleOf(
  container: ContainerSpec,
  spec: PodSpecDetail,
  { sinceCreated, stopSignal }: { readonly sinceCreated?: number | undefined; readonly stopSignal?: string | undefined } = {},
): readonly LifecycleModel[] {
  return [startOf(container, sinceCreated), runOf(container, spec), stopOf(container, spec, stopSignal)].filter((model): model is LifecycleModel => model !== undefined);
}
