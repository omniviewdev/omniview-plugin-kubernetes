import { describe, expect, it } from 'vitest';

import { MASK } from '../../kinds/detail/metadata';
import { problemSection } from '../../kinds/detail/problemSection';
import { hostRecord } from '../../kinds/testing';
import { podDetail } from '../data/object';

import { coveredChecks, podProblems } from './problems';

// What is wrong with a Pod, from its own status: said first on its page.

const NOW = Date.parse('2026-12-25T12:00:00Z');
const pod = (status: object, spec: object = { containers: [{ name: 'app', image: 'nginx' }] }) => podDetail(hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec, status }));
const container = (more: object) => ({ name: 'app', ready: false, restartCount: 5, ...more });
const LOG = 'starting\nFATAL: cannot reach db:5432\n';
const crashed = { terminated: { exitCode: 1, reason: 'Error', message: LOG, finishedAt: '2026-12-25T11:58:00Z' } };

describe('what is wrong with a Pod', () => {
  it('says a container that keeps stopping with the last line it wrote, and the same between two crashes', () => {
    const waiting = podProblems(pod({ phase: 'Running', containerStatuses: [container({ state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off' } }, lastState: crashed })] }), NOW);
    const running = podProblems(pod({ phase: 'Running', containerStatuses: [container({ ready: true, state: { running: {} }, lastState: crashed })] }), NOW);

    for (const found of [waiting, running]) {
      expect(found.problems).toEqual([{ key: 'app', word: 'CrashLoopBackOff', role: 'error', subject: 'app', detail: 'FATAL: cannot reach db:5432', meta: 'Exit 1 · 5 restarts', note: LOG }]);
      expect(found).toMatchObject({ crashed: 'app', idle: true });
    }
  });

  it('says what a line of JSON says, with why, and keeps the line behind it', () => {
    const said = (message: string) => podProblems(pod({ phase: 'Running', containerStatuses: [container({ state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, message } } })] }), NOW).problems[0];
    const line = '{"time":"2026-12-25T11:58:00Z","level":"fatal","msg":"cannot open the store","error":"dial tcp: refused","shard":7}';

    expect(said(`starting\n${line}\n`)).toMatchObject({ detail: 'cannot open the store \u00b7 dial tcp: refused', note: `starting\n${line}\n` });
    expect(said('{"severity":"ERROR","message":"no store","err":{"message":"refused"}}')?.detail).toBe('no store \u00b7 refused');
    expect(said('{"msg":"failed: refused","error":"refused"}')?.detail).toBe('failed: refused');
    expect(said('{\n  "message": "no store"\n}')?.detail).toBe('no store');
    for (const other of ['{"level":"fatal","code":3}', '{"msg":"cut', '[1,2]', '{"msg":{"a":1}}', '{"msg":" "}']) {
      expect(said(other)?.detail).toBe(other);
    }
  });

  it.each([
    ['an &, as Go writes it', String.raw`Ab12\u0026Cd34rest`],
    ['an &', 'Ab12&Cd34rest'],
    ['the end of a line', String.raw`Ab12\nCd34rest`],
    ['a tab', String.raw`Ab12\tCd34rest`],
    ['a quote, as .NET writes it', String.raw`Ab12\u0027Cd34rest`],
    ['a double quote, as .NET writes it', String.raw`Ab12\u0022Cd34rest`],
    ['a semicolon, written as a number', String.raw`Ab12\u003bCd34rest`],
  ])('covers the whole of a password with %s in it', (_, password) => {
    const message = `{"level":"fatal","msg":"bad login password=${password}","error":"token=${password}"}`;
    const found = podProblems(pod({ phase: 'Running', containerStatuses: [container({ state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, message } } })] }), NOW);
    const [row] = problemSection(found.problems, { of: 'Container', figure: 'Last exit' })!.rows;

    expect(row.detail).toBe(`bad login password=${MASK} \u00b7 token=${MASK}`);
    expect(row.detail).not.toMatch(/Ab12|Cd34/);
  });

  it('covers no cause that follows the name of a credential', () => {
    const message = '{"msg":"failed to get secret","error":"permission denied"}';
    const found = podProblems(pod({ phase: 'Running', containerStatuses: [container({ state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, message } } })] }), NOW);

    expect(problemSection(found.problems, { of: 'Container', figure: 'Last exit' })!.rows[0].detail).toBe('failed to get secret \u00b7 permission denied');
  });

  it('says nothing of a container that runs, however often it was started again long ago', () => {
    const old = { terminated: { ...crashed.terminated, finishedAt: '2026-12-20T00:00:00Z' } };
    const found = podProblems(pod({ phase: 'Running', containerStatuses: [container({ ready: true, state: { running: {} }, lastState: old })] }), NOW);

    expect(found).toEqual({ problems: [], idle: false });
  });

  const clean = { terminated: { exitCode: 0, reason: 'Completed', finishedAt: '2026-12-25T11:58:00Z' } };
  const waits = { waiting: { reason: 'CrashLoopBackOff' } };
  const runs = { running: { startedAt: '2026-12-25T11:59:59Z' } };
  const words = (status: object, spec?: object) => podProblems(pod({ phase: 'Running', ...status }, spec), NOW).problems.map(({ word }) => word);

  it('says a loop of a container that ends with 0 and is started again, the same through every turn', () => {
    for (const state of [waits, clean, runs]) {
      expect(words({ containerStatuses: [container({ state, lastState: clean })] })).toEqual(['CrashLoopBackOff']);
    }
  });

  it('says nothing of an end with 0 that is one of few, or that nothing starts again', () => {
    expect(words({ containerStatuses: [container({ restartCount: 1, state: clean, lastState: clean })] })).toEqual([]);
    const spec = (more: object) => ({ containers: [{ name: 'app', image: 'nginx' }], ...more });
    expect(words({ containerStatuses: [container({ state: clean, lastState: crashed })] }, spec({ restartPolicy: 'OnFailure' }))).toEqual([]);
    const own = { containers: [{ name: 'app', image: 'nginx', restartPolicy: 'Never', restartPolicyRules: [{ action: 'Restart', exitCodes: { operator: 'In', values: [42] } }] }] };
    expect(words({ containerStatuses: [container({ state: clean })] }, own)).toEqual([]);
    expect(words({ containerStatuses: [container({ state: clean })] }, { containers: [{ ...own.containers[0], restartPolicyRules: [{ action: 'Restart', exitCodes: { operator: 'NotIn', values: [42] } }] }] })).toEqual(['CrashLoopBackOff']);
  });

  it('says a sidecar that ends with 0 loops while a container beside it is still to end, and an init container that ran to its end never', () => {
    const spec = { restartPolicy: 'Never', initContainers: [{ name: 'app', image: 'proxy', restartPolicy: 'Always' }], containers: [{ name: 'main', image: 'job' }] };
    const main = (state: object) => [{ name: 'main', ready: false, restartCount: 0, state }];
    expect(words({ initContainerStatuses: [container({ state: clean })], containerStatuses: main(runs) }, spec)).toEqual(['CrashLoopBackOff']);
    expect(words({ initContainerStatuses: [container({ state: clean })], containerStatuses: main(clean) }, spec)).toEqual([]);
    const init = { initContainers: [{ name: 'app', image: 'setup' }], containers: [{ name: 'main', image: 'nginx' }] };
    expect(words({ initContainerStatuses: [container({ state: clean, lastState: crashed })], containerStatuses: [{ name: 'main', ready: true, restartCount: 0, state: runs }] }, init)).toEqual([]);
  });

  it('says no loop of a Pod that is over or being deleted, whose containers are started no more', () => {
    const ended = { containerStatuses: [container({ state: clean })] };
    expect(words({ ...ended, phase: 'Failed', reason: 'DeadlineExceeded' })).toEqual(['DeadlineExceeded']);
    expect(words({ ...ended, phase: 'Succeeded' })).toEqual([]);
    const leaving = podDetail(hostRecord({ metadata: { name: 'web', namespace: 'shop', deletionTimestamp: '2026-12-25T11:59:00Z' }, spec: { containers: [{ name: 'app', image: 'nginx' }] }, status: { phase: 'Running', ...ended } }));
    expect(podProblems(leaving, NOW).problems).toEqual([]);
  });

  it('says nothing of a sidecar that is stopped at the end of a Job, with whatever code', () => {
    const spec = { restartPolicy: 'Never', initContainers: [{ name: 'app', image: 'proxy', restartPolicy: 'Always' }], containers: [{ name: 'main', image: 'job' }] };
    const containerStatuses = [{ name: 'main', ready: false, restartCount: 0, state: clean }];
    for (const restartCount of [0, 5]) {
      const state = { terminated: { exitCode: 143, reason: 'Error', finishedAt: '2026-12-25T11:59:00Z' } };
      expect(words({ initContainerStatuses: [container({ restartCount, state })], containerStatuses }, spec)).toEqual([]);
    }
  });

  it('says how a container that is not started again failed, and no loop of it', () => {
    const rule = { restartPolicy: 'Never', restartPolicyRules: [{ action: 'Restart', exitCodes: { operator: 'In', values: [42] } }] };
    const spec = { containers: [{ name: 'app', image: 'nginx', ...rule }] };
    expect(words({ containerStatuses: [container({ state: crashed, lastState: crashed })] }, spec)).toEqual(['Error']);
    const again = { terminated: { ...crashed.terminated, exitCode: 42 } };
    expect(words({ containerStatuses: [container({ state: again, lastState: again })] }, spec)).toEqual(['CrashLoopBackOff']);
  });

  it('counts a container that runs from the start of its run where the run before is not told, and reads no log of that one', () => {
    const found = (restartCount: number, startedAt: string) => podProblems(pod({ phase: 'Running', containerStatuses: [container({ restartCount, ready: true, state: { running: { startedAt } }, lastState: {} })] }), NOW);
    const looping = found(5, '2026-12-25T11:59:00Z');
    expect(looping.problems.map(({ word }) => word)).toEqual(['CrashLoopBackOff']);
    expect(looping.crashed).toBeUndefined();
    expect(looping.due).toBe(Date.parse('2026-12-25T12:09:00Z'));
    expect(found(2, '2026-12-25T11:59:00Z').problems).toEqual([]);
    expect(found(5, '2026-12-25T11:00:00Z').problems).toEqual([]);
  });

  it('says an image that cannot be pulled, and nothing of a container that is only being made', () => {
    const message = 'Back-off pulling image "nginx:nope"';
    const found = podProblems(pod({ phase: 'Pending', containerStatuses: [container({ restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff', message } } })] }), NOW);
    expect(found.problems).toEqual([{ key: 'app', word: 'ImagePullBackOff', role: 'error', subject: 'app', detail: message, note: message }]);
    expect(found.crashed).toBeUndefined();

    expect(podProblems(pod({ phase: 'Pending', containerStatuses: [container({ restartCount: 0, state: { waiting: { reason: 'ContainerCreating' } } })] }), NOW)).toEqual({ problems: [], idle: true });
  });

  it('says why a Pod is not on a node, and why one was put off it', () => {
    const message = '0/2 nodes are available: 2 Insufficient cpu.';
    expect(podProblems(pod({ phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message }] }), NOW).problems)
      .toEqual([{ key: 'scheduled', word: 'Not scheduled', role: 'attention', subject: 'Pod', detail: message, note: message }]);
    expect(podProblems(pod({ phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: memory.' }), NOW).problems)
      .toEqual([{ key: 'pod', word: 'Evicted', role: 'error', subject: 'Pod', detail: 'The node was low on resource: memory.', note: 'The node was low on resource: memory.' }]);
  });

  const running = (startedAt: string) => ({ running: { startedAt } });
  const longRunning = running('2026-12-22T00:00:00Z');
  const longAgo = { terminated: { ...crashed.terminated, finishedAt: '2026-12-22T00:00:00Z' } };

  it('says nothing of a finished Job that failed once before it completed', () => {
    const done = container({ restartCount: 1, state: { terminated: { exitCode: 0, reason: 'Completed' } }, lastState: crashed });

    expect(podProblems(pod({ phase: 'Succeeded', containerStatuses: [done] }), NOW)).toEqual({ problems: [], idle: true });
  });

  it('says a container that runs for days and is not ready is not ready, and keeps its usage', () => {
    for (const more of [{ lastState: longAgo }, { restartCount: 0 }]) {
      const found = podProblems(pod({ phase: 'Running', containerStatuses: [container({ state: longRunning, ...more })] }), NOW);

      expect(found.problems).toMatchObject([{ word: 'Not ready', role: 'attention', subject: 'app' }]);
      expect(found.problems[0]?.detail).toBeUndefined();
      // The check that finds the same is not listed beside it.
      expect(found.covers).toEqual(['kubernetes/pod.not-ready']);
      expect(found).toMatchObject({ idle: false });
      expect(found.crashed).toBeUndefined();
    }
  });

  it('says nothing is wrong of a container that has only started, of an init container at work, or of a Pod being deleted', () => {
    const fresh = container({ restartCount: 0, state: running('2026-12-25T11:59:30Z') });
    expect(podProblems(pod({ phase: 'Running', containerStatuses: [fresh] }), NOW).problems).toEqual([]);
    expect(podProblems(pod({ phase: 'Pending', initContainerStatuses: [container({ name: 'setup', restartCount: 0, state: longRunning })] }), NOW).problems).toEqual([]);

    const deleting = podDetail(hostRecord({ metadata: { name: 'web', namespace: 'shop', deletionTimestamp: '2026-12-25T11:00:00Z' }, spec: { containers: [] }, status: { phase: 'Running', containerStatuses: [container({ restartCount: 0, state: longRunning })] } }));
    expect(podProblems(deleting, NOW).problems).toEqual([]);
  });

  it('says a container that was killed for its memory was killed for it, not only that it keeps stopping', () => {
    const killed = { terminated: { exitCode: 137, reason: 'OOMKilled', finishedAt: '2026-12-25T11:58:00Z' } };
    const found = podProblems(pod({ phase: 'Running', containerStatuses: [container({ state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container' } }, lastState: killed })] }), NOW);

    expect(found.problems).toMatchObject([{ word: 'OOMKilled', meta: 'Exit 137 · 5 restarts' }]);
    expect(found.problems[0]?.detail).toBeUndefined();
    expect(found.covers).toEqual(['kubernetes/pod.oom-killed', 'kubernetes/pod.crash-loop']);
  });

  it('names the checks that say the same as what it shows', () => {
    const waiting = (reason: string) => podProblems(pod({ phase: 'Pending', containerStatuses: [container({ restartCount: 0, state: { waiting: { reason } } })] }), NOW).covers;

    expect(waiting('ImagePullBackOff')).toEqual(['kubernetes/pod.image-pull']);
    expect(waiting('CreateContainerConfigError')).toEqual(['kubernetes/pod.container-config']);
    expect(podProblems(pod({ phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }] }), NOW).covers).toEqual(['kubernetes/pod.unschedulable']);
  });

  it('names the check of a failed Pod, and of one that is not made only where the page says why', () => {
    const failed = podProblems(pod({ phase: 'Failed', reason: 'Evicted', message: 'low on memory' }), NOW);
    expect(failed.covers).toEqual(['kubernetes/pod.failed']);

    const found = podProblems(pod({ phase: 'Pending', containerStatuses: [] }), NOW);
    expect(coveredChecks(found, undefined)).toBeUndefined();
    expect(coveredChecks(found, { key: 'app', word: 'FailedMount', role: 'attention', subject: 'app' })).toEqual(['kubernetes/pod.stuck-creating']);
  });

  it('names a container that is still being made after more than a minute, to ask why', () => {
    const made = (created: string) => podProblems(podDetail(hostRecord({ metadata: { name: 'web', namespace: 'shop', creationTimestamp: created }, spec: { containers: [] }, status: { phase: 'Pending', containerStatuses: [container({ restartCount: 0, state: { waiting: { reason: 'ContainerCreating' } } })] } })), NOW);

    expect(made('2026-12-25T11:50:00Z').making).toEqual({ word: 'ContainerCreating', subject: 'app' });
    expect(made('2026-12-25T11:59:30Z').making).toBeUndefined();
  });
});
