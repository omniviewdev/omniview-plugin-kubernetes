import { describe, expect, it } from 'vitest';

import { hostRecord } from '../../kinds/testing';
import { podDetail } from '../data/object';

import { podProblems } from './problems';

// What is wrong with a Pod, from its own status: said first on its page.

const NOW = Date.parse('2026-12-25T12:00:00Z');
const pod = (status: object) => podDetail(hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { containers: [{ name: 'app', image: 'nginx' }] }, status }));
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

  it('says nothing of a container that runs, however often it was started again long ago', () => {
    const old = { terminated: { ...crashed.terminated, finishedAt: '2026-12-20T00:00:00Z' } };
    const found = podProblems(pod({ phase: 'Running', containerStatuses: [container({ ready: true, state: { running: {} }, lastState: old })] }), NOW);

    expect(found).toEqual({ problems: [], idle: false });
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
});
