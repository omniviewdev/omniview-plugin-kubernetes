import { describe, expect, it } from 'vitest';

import { podSpecOf, type ContainerPort, type ProbeAction } from './object';
import { actionText, lifecycleOf, spanText, type LifecycleModel } from './probes';
import { containerNamed, labPod } from './testing';

// The probes and the hooks of a container as rows on three timelines, Start, Run and Stop, each on its own axis in seconds: what the kubelet does and when, from the numbers of the spec and nothing else. A row says the handler, a wait
// before the first check, a check at each period, the window of checks that ends in what the kubelet does (kills the container, restarts it, takes it out of service), and the span that window is.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const lifecycle = (name: string) => lifecycleOf(containerNamed(SHOWCASE, name), SHOWCASE);
const part = (models: readonly LifecycleModel[], id: LifecycleModel['id']) => models.find((model) => model.id === id);
const row = (model: LifecycleModel | undefined, id: string) => model?.rows.find((candidate) => candidate.id === id);

const spec = (container: Record<string, unknown>, more: Record<string, unknown> = {}) => {
  const decoded = podSpecOf({ ...more, containers: [{ name: 'c', ...container }] });
  return { decoded, models: lifecycleOf(containerNamed(decoded, 'c'), decoded) };
};

describe('what a container does when it starts, runs and stops, as the lab\'s container has it', () => {
  const models = lifecycle('api');

  it('has a timeline for each of the three, in the order they happen', () => {
    expect(models.map((model) => model.label)).toEqual(['Start', 'Run', 'Stop']);
  });

  it('has, on Start, the hook that runs when the container is made and the startup probe that gates it, the probe\'s budget being what the axis is as long as', () => {
    const start = part(models, 'start');
    expect(start?.rows.map((candidate) => candidate.id)).toEqual(['postStart', 'startup']);
    expect(start?.domain).toEqual([0, 61]);
    expect(row(start, 'postStart')).toMatchObject({ label: 'postStart', meta: 'exec sh -c echo started > /www/started', marks: [{ at: 0, label: 'postStart' }] });
    expect(row(start, 'startup')).toEqual({
      id: 'startup',
      label: 'Startup',
      meta: 'GET :http 8080 /healthz',
      spans: [
        { from: 0, to: 1, label: 'Initial delay 1 s', shape: 'hatch' },
        { from: 1, to: 61, label: 'Fails after 30 checks, 1 min', shape: 'bracket', tone: 'warning' },
      ],
      cadence: { from: 1, every: 2, until: 61, label: 'Every 2 s' },
      marks: [{ at: 61, label: 'Container killed', icon: 'close', tone: 'error' }],
      value: '1 min 1 s',
    });
  });

  it('has, on Run, the liveness probe that restarts the container and the readiness probe that takes it out of service, each as a wait, a window of checks and what ends it', () => {
    const run = part(models, 'run');
    expect(run?.rows.map((candidate) => candidate.id)).toEqual(['liveness', 'readiness']);
    expect(row(run, 'liveness')).toEqual({
      id: 'liveness',
      label: 'Liveness',
      meta: 'GET :8080 /healthz',
      spans: [
        { from: 0, to: 5, label: 'Initial delay 5 s', shape: 'hatch' },
        { from: 5, to: 35, label: 'Fails after 3 checks, 30 s', shape: 'bracket', tone: 'warning' },
      ],
      cadence: { from: 5, every: 10, label: 'Every 10 s' },
      marks: [{ at: 35, label: 'Container restarted', icon: 'rotate-cw', tone: 'error' }],
      value: '30 s',
    });
    expect(row(run, 'readiness')).toEqual({
      id: 'readiness',
      label: 'Readiness',
      meta: 'TCP :8080',
      spans: [{ from: 0, to: 10, label: 'Fails after 2 checks, 10 s', shape: 'bracket', tone: 'warning' }],
      cadence: { from: 0, every: 5, label: 'Every 5 s' },
      marks: [{ at: 10, label: 'Out of service', icon: 'circle-minus', tone: 'warning' }],
      value: '10 s',
    });
  });

  it('has an axis on Run that reaches past the window of the slowest probe, so that its checks go on beyond what they end in', () => {
    const [from, to] = part(models, 'run')?.domain ?? [0, 0];
    expect(from).toBe(0);
    expect(to).toBe(55);
  });

  it('has, on Stop, the hook that runs before the signal, with its length when it sleeps, and the grace period that ends in the kill, the signal going out when the hook ends', () => {
    const stop = part(models, 'stop');
    expect(stop?.domain).toEqual([0, 45]);
    expect(row(stop, 'preStop')).toEqual({ id: 'preStop', label: 'preStop', meta: 'sleep 5 s', spans: [{ from: 0, to: 5, label: 'Sleeps 5 s' }], value: '5 s' });
    // The image's own signal is not in the spec, and a Pod of a cluster that does not report it does not say it either: the row names no signal.
    expect(row(stop, 'grace')).toEqual({
      id: 'grace',
      label: 'Grace',
      spans: [{ from: 0, to: 45, label: 'Grace period 45 s', shape: 'bracket' }],
      marks: [{ at: 5, label: 'Stop signal' }, { at: 45, label: 'SIGKILL', icon: 'close', tone: 'error' }],
      value: '45 s',
    });
  });

  it('is a Stop that has only its grace period for a container with no hook when the Pod\'s grace period is not the default', () => {
    const worker = lifecycle('worker');
    expect(worker.map((model) => model.id)).toEqual(['run', 'stop']);
    expect(part(worker, 'stop')?.rows.map((candidate) => candidate.id)).toEqual(['grace']);
    expect(row(part(worker, 'run'), 'readiness')).toMatchObject({ meta: 'exec sh -c test -d /tmp', value: '15 s' });
    expect(lifecycle('debugger').map((model) => model.id)).toEqual(['stop']);
  });
});

describe('a container with nothing to say of how it lives', () => {
  it('has no timeline: no probe, no hook, and a grace period that is the default', () => {
    expect(spec({}).models).toEqual([]);
    expect(spec({}, { terminationGracePeriodSeconds: 30 }).models).toEqual([]);
  });

  it('has a Stop for a signal of its own, which is what the kubelet sends instead of SIGTERM', () => {
    const { models } = spec({ lifecycle: { stopSignal: 'SIGUSR1' } });
    expect(part(models, 'stop')?.rows.map((candidate) => [candidate.id, candidate.meta])).toEqual([['grace', 'SIGUSR1']]);
    expect(row(part(models, 'stop'), 'grace')?.marks?.[0]).toMatchObject({ at: 0, label: 'SIGUSR1' });
  });

  it('is on a Stop of 30 seconds when the Pod states no grace period, which is the platform\'s', () => {
    const { models } = spec({ lifecycle: { preStop: { exec: { command: ['drain'] } } } });
    expect(part(models, 'stop')?.domain).toEqual([0, 30]);
    expect(row(part(models, 'stop'), 'preStop')).toMatchObject({ meta: 'exec drain', marks: [{ at: 0, label: 'preStop' }] });
    expect(row(part(models, 'stop'), 'preStop')?.spans).toBeUndefined();
  });
});

describe('the moment the signal that stops a container is sent', () => {
  const stopOf = (container: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const { models } = spec(container, more);
    return part(models, 'stop');
  };
  const signalAt = (model: LifecycleModel | undefined) => row(model, 'grace')?.marks?.filter((mark) => mark.label !== 'SIGKILL').map((mark) => mark.at);

  it('is zero for a container with no hook: the Pod is told to stop and the signal goes out at once', () => {
    expect(signalAt(stopOf({}, { terminationGracePeriodSeconds: 60 }))).toEqual([0]);
  });

  it('is the end of a hook that sleeps: the kubelet sends the signal after the hook, and the grace period counts from before it', () => {
    const stop = stopOf({ lifecycle: { preStop: { sleep: { seconds: 8 } } } }, { terminationGracePeriodSeconds: 60 });
    expect(signalAt(stop)).toEqual([8]);
    expect(row(stop, 'grace')?.spans).toEqual([{ from: 0, to: 60, label: 'Grace period 1 min', shape: 'bracket' }]);
  });

  it('is never after the kill: a hook that sleeps for longer than the grace period is cut off by it', () => {
    expect(signalAt(stopOf({ lifecycle: { preStop: { sleep: { seconds: 90 } } } }, { terminationGracePeriodSeconds: 20 }))).toEqual([20]);
  });

  it('is not drawn for a hook whose length the spec does not say, a command or a request: the mark would say a moment nobody knows', () => {
    for (const preStop of [{ exec: { command: ['drain'] } }, { httpGet: { port: 8080, path: '/stop' } }]) {
      const stop = stopOf({ lifecycle: { preStop } }, { terminationGracePeriodSeconds: 60 });
      expect(signalAt(stop)).toEqual([]);
      expect(row(stop, 'grace')?.marks).toEqual([{ at: 60, label: 'SIGKILL', icon: 'close', tone: 'error' }]);
    }
  });

  it('is not drawn for a hook that sleeps without saying for how long', () => {
    expect(signalAt(stopOf({ lifecycle: { preStop: { sleep: {} } } }, { terminationGracePeriodSeconds: 60 }))).toEqual([]);
  });

  it('has no hook when the Pod gives no grace: the kubelet does not run a hook it has no time for', () => {
    const stop = stopOf({ lifecycle: { preStop: { sleep: { seconds: 5 } } } }, { terminationGracePeriodSeconds: 0 });
    expect(stop?.rows.map((candidate) => candidate.id)).toEqual(['grace']);
    expect(row(stop, 'grace')?.value).toBe('0 s');
  });
});

describe('the signal that stops a container', () => {
  const decoded = podSpecOf({ containers: [{ name: 'c', lifecycle: { preStop: { sleep: { seconds: 2 } } } }, { name: 'plain' }] });
  const stopWith = (name: string, stopSignal: string | undefined) => part(lifecycleOf(containerNamed(decoded, name), decoded, stopSignal === undefined ? {} : { stopSignal }), 'stop');

  it('is the one the Pod\'s status says for a container whose spec names none, which is the image\'s own (nginx stops on SIGQUIT)', () => {
    const stop = stopWith('c', 'SIGQUIT');
    expect(row(stop, 'grace')).toMatchObject({ meta: 'SIGQUIT', marks: [{ at: 2, label: 'SIGQUIT' }, { label: 'SIGKILL' }] });
  });

  it('is a reason for a Stop of its own when it is not SIGTERM, and none when it is, which every container has', () => {
    expect(stopWith('plain', 'SIGQUIT')?.rows.map((candidate) => [candidate.id, candidate.meta])).toEqual([['grace', 'SIGQUIT']]);
    expect(stopWith('plain', 'SIGTERM')).toBeUndefined();
    expect(stopWith('plain', undefined)).toBeUndefined();
  });

  it('is the container\'s own when the spec names one, whatever the status says', () => {
    const named = podSpecOf({ containers: [{ name: 'c', lifecycle: { stopSignal: 'SIGUSR1' } }] });
    const stop = part(lifecycleOf(containerNamed(named, 'c'), named, { stopSignal: 'SIGQUIT' }), 'stop');
    expect(row(stop, 'grace')).toMatchObject({ meta: 'SIGUSR1', marks: [{ label: 'SIGUSR1' }, { label: 'SIGKILL' }] });
  });

  it('is not said where nothing says it: a row that names no signal, and a mark that says what it is', () => {
    const stop = stopWith('c', undefined);
    expect(row(stop, 'grace')?.meta).toBeUndefined();
    expect(row(stop, 'grace')?.marks?.[0]).toMatchObject({ at: 2, label: 'Stop signal' });
  });
});

describe('what a failed liveness probe does', () => {
  const probe = { livenessProbe: { exec: { command: ['true'] } } };
  const outcome = (container: Record<string, unknown>, more: Record<string, unknown> = {}) => row(part(spec({ ...probe, ...container }, more).models, 'run'), 'liveness')?.marks?.[0];

  it('is a restart for a Pod that restarts its containers: the policy it has when it says none, Always, and OnFailure', () => {
    for (const restartPolicy of [undefined, 'Always', 'OnFailure']) {
      expect(outcome({}, restartPolicy === undefined ? {} : { restartPolicy })).toMatchObject({ label: 'Container restarted', icon: 'rotate-cw' });
    }
  });

  it('is a kill, with nothing to restart the container after it, for a Pod that never restarts one: the Pods of a Job', () => {
    expect(outcome({}, { restartPolicy: 'Never' })).toMatchObject({ at: 30, label: 'Container killed', icon: 'close', tone: 'error' });
  });

  it('is the container\'s own restart policy over the Pod\'s, where the container has one', () => {
    expect(outcome({ restartPolicy: 'Always' }, { restartPolicy: 'Never' })).toMatchObject({ label: 'Container restarted' });
    expect(outcome({ restartPolicy: 'Never' }, { restartPolicy: 'Always' })).toMatchObject({ label: 'Container killed' });
  });

  it('does not change what a failed readiness probe does, which takes a container out of service whether or not the Pod restarts it', () => {
    const { models } = spec({ readinessProbe: { exec: { command: ['true'] } } }, { restartPolicy: 'Never' });
    expect(row(part(models, 'run'), 'readiness')?.marks?.[0]).toMatchObject({ label: 'Out of service' });
  });
});

describe('the numbers of a probe that the spec does not state', () => {
  it('are the platform\'s own: a check every 10 seconds, three failures, and no wait', () => {
    const { models } = spec({ livenessProbe: { exec: { command: ['true'] } } });
    expect(row(part(models, 'run'), 'liveness')).toMatchObject({ cadence: { from: 0, every: 10 }, spans: [{ from: 0, to: 30, shape: 'bracket' }], value: '30 s' });
  });

  it('say, in the mark of a probe that has a grace period of its own, how long the container is given to stop when the probe fails', () => {
    const { models } = spec({ livenessProbe: { exec: { command: ['true'] }, terminationGracePeriodSeconds: 5 } });
    expect(row(part(models, 'run'), 'liveness')?.marks).toEqual([{ at: 30, label: 'Container restarted, grace 5 s', icon: 'rotate-cw', tone: 'error' }]);
  });

  it('are not drawn for a probe that has no handler', () => {
    const { models } = spec({ readinessProbe: { periodSeconds: 5 } });
    expect(part(models, 'run')).toBeUndefined();
  });
});

describe('the now line of a container that has not started', () => {
  it('stands at the seconds since it was made, on Start only, and only when Start has something to wait for', () => {
    const decoded = podSpecOf(labPod('showcase').spec);
    const models = lifecycleOf(containerNamed(decoded, 'api'), decoded, { sinceCreated: 12 });
    expect(part(models, 'start')?.now).toEqual({ at: 12, label: 'Now', tone: 'info' });
    expect(part(models, 'run')?.now).toBeUndefined();
    expect(part(lifecycleOf(containerNamed(decoded, 'api'), decoded), 'start')?.now).toBeUndefined();
    const bare = podSpecOf({ containers: [{ name: 'c', livenessProbe: { exec: { command: ['true'] } } }] });
    expect(lifecycleOf(containerNamed(bare, 'c'), bare, { sinceCreated: 12 }).map((model) => model.id)).toEqual(['run']);
  });
});

describe('the words of a handler', () => {
  const PORTS: readonly ContainerPort[] = [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { name: 'grpc', containerPort: 9000, protocol: 'TCP' }];
  const words = (action: ProbeAction) => actionText(action, PORTS);

  it.each<[string, ProbeAction, string]>([
    ['a request by port number', { kind: 'httpGet', port: 8080, path: '/healthz' }, 'GET :8080 /healthz'],
    ['a request by a port name, with the number it names', { kind: 'httpGet', port: 'http', path: '/ready' }, 'GET :http 8080 /ready'],
    ['a request with no path, which is the root', { kind: 'httpGet', port: 8080 }, 'GET :8080 /'],
    ['a request to a host that is not the Pod', { kind: 'httpGet', port: 8080, path: '/x', host: 'example.test' }, 'GET example.test:8080 /x'],
    ['a request over TLS', { kind: 'httpGet', port: 8443, path: '/x', scheme: 'HTTPS' }, 'HTTPS :8443 /x'],
    ['a request to a name the container does not declare', { kind: 'httpGet', port: 'web', path: '/x' }, 'GET :web /x'],
    ['a connection', { kind: 'tcpSocket', port: 8080 }, 'TCP :8080'],
    ['a connection by a port name', { kind: 'tcpSocket', port: 'grpc' }, 'TCP :grpc 9000'],
    ['a connection to a host', { kind: 'tcpSocket', port: 5432, host: 'db' }, 'TCP db:5432'],
    ['a gRPC check of a service', { kind: 'grpc', port: 9000, service: 'health' }, 'gRPC :9000 health'],
    ['a gRPC check of the server', { kind: 'grpc', port: 9000 }, 'gRPC :9000'],
    ['a command', { kind: 'exec', command: ['cat', '/tmp/ready'] }, 'exec cat /tmp/ready'],
    ['a command with nothing in it', { kind: 'exec', command: [] }, 'exec'],
    ['a sleep', { kind: 'sleep', seconds: 5 }, 'sleep 5 s'],
    ['a long sleep', { kind: 'sleep', seconds: 90 }, 'sleep 1 min 30 s'],
  ])('is, for %s, %s', (_what, action, expected) => {
    expect(words(action)).toBe(expected);
  });
});

describe('a span of seconds in words', () => {
  it.each([
    [0, '0 s'],
    [1, '1 s'],
    [59, '59 s'],
    [60, '1 min'],
    [61, '1 min 1 s'],
    [100, '1 min 40 s'],
    [160, '2 min 40 s'],
    [3600, '1 h'],
    [3660, '1 h 1 min'],
    [7325, '2 h 2 min'],
  ])('is %d as %s', (seconds, words) => {
    expect(spanText(seconds)).toBe(words);
  });
});
