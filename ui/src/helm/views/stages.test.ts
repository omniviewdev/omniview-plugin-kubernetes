import { describe, expect, it } from 'vitest';

import { known, unknown, type HookMember, type ReleaseFacts } from './facts';
import { stagesOf, took } from './stages';
import type { HookStatus } from './words';

const at = (seconds: number) => new Date(Date.parse('2026-11-04T16:26:20Z') + seconds * 1000).toISOString();
const hook = (name: string, events: readonly string[], status: HookStatus, from?: number, weight = 0): HookMember =>
  ({ id: name, ref: { group: 'batch', kind: 'Job', name }, relation: 'hook', revision: 3, live: unknown('Not read'), hook: { events, weight, status, from: from === undefined ? undefined : at(from), logs: unknown('Not read') } });
const both = ['pre-install', 'pre-upgrade', 'post-install', 'post-upgrade'];
const facts = (hooks: readonly HookMember[], head: Partial<ReleaseFacts['head']> = {}, stoppedAt?: 'before' | 'after') => ({ members: hooks, head: { number: 3, status: 'Deployed', at: at(0), note: 'Upgrade complete', change: known({}) , ...head }, record: { stoppedAt } }) as unknown as ReleaseFacts;
const marks = (read: ReleaseFacts, name: string) => { const stages = stagesOf(read), one = stages.hooks.find(item => item.id === name)!; return Object.fromEntries(stages.all.flatMap(stage => { const mark = stages.mark(one, stage); return mark ? [[stage, mark]] : []; })); };

describe('what a hook did at each stage', () => {
  it('is that it passed before the objects too, where the revision was deployed', () => {
    expect(marks(facts([hook('role', both, 'Succeeded', 14)]), 'role')).toEqual({ 'pre-install': 'not run', 'post-install': 'not run', 'pre-upgrade': 'passed', 'post-upgrade': 'passed' });
  });
  it('is not known where the one run that Helm keeps can be of either stage', () => {
    const failed = { status: 'Failed' as const, note: 'Upgrade "web" failed: timed out' };
    expect(marks(facts([hook('role', both, 'Failed', 1)], failed), 'role')).toMatchObject({ 'pre-upgrade': 'unknown', 'post-upgrade': 'unknown' });
    // It ran last before the objects or after them. Both mean that it passed before them.
    expect(marks(facts([hook('role', both, 'Succeeded', 1)], failed), 'role')).toMatchObject({ 'pre-upgrade': 'passed', 'post-upgrade': 'unknown' });
  });
  it('is known where the runs say at which stage the operation stopped', () => {
    const list = [hook('role', both, 'Succeeded', 1), hook('create', ['pre-upgrade'], 'Failed', 2), hook('patch', ['post-upgrade'], 'Not run')];
    expect(marks(facts(list, { status: 'Failed', note: 'Upgrade "web" failed: BackoffLimitExceeded. Details withheld.' }, 'before'), 'role')).toMatchObject({ 'pre-upgrade': 'passed', 'post-upgrade': 'not run' });
    expect(marks(facts([hook('role', both, 'Failed', 9), hook('patch', ['post-upgrade'], 'Succeeded', 8)], { status: 'Failed', note: 'Upgrade "web" failed: BackoffLimitExceeded. Details withheld.' }, 'after'), 'role')).toMatchObject({ 'pre-upgrade': 'passed', 'post-upgrade': 'failed' });
  });
  it('is nothing of a run that a rollback copied from an older revision', () => {
    const read = facts([hook('role', ['post-rollback'], 'Succeeded', -900)], { note: 'Rollback to 1' });
    expect(marks(read, 'role')).toEqual({ 'post-rollback': 'not run' });
    expect(stagesOf(read).ran).toBe(0);
  });
  it('is not told of a hook that is a test as well', () => {
    expect(marks(facts([hook('check', ['post-upgrade', 'test'], 'Succeeded', 500)]), 'check')).toEqual({ 'post-upgrade': 'unknown', test: 'unknown' });
  });
  it('finds the operation without a message by the hooks that ran', () => {
    expect(marks(facts([hook('create', ['pre-install', 'pre-upgrade'], 'Succeeded', 1), hook('patch', ['post-upgrade'], 'Succeeded', 3)], { note: 'Withheld' }), 'create')).toEqual({ 'pre-install': 'not run', 'pre-upgrade': 'passed' });
    expect(marks(facts([hook('create', ['pre-install', 'pre-upgrade'], 'Succeeded', 1)], { note: 'Withheld' }), 'create')).toEqual({ 'pre-install': 'unknown', 'pre-upgrade': 'unknown' });
  });
});

it('counts a hook of two stages once, and puts the hooks in the order in which they run', () => {
  const read = stagesOf(facts([hook('test', ['test'], 'Not run'), hook('patch', ['post-upgrade'], 'Succeeded', 9), hook('late', both, 'Succeeded', 8, 5), hook('early', both, 'Succeeded', 7, -5)]));
  expect(read.ran).toBe(3);
  expect(read.hooks.map(({ id }) => id)).toEqual(['early', 'late', 'patch', 'test']);
  expect(read.all).toEqual(['pre-install', 'post-install', 'pre-upgrade', 'post-upgrade', 'test']);
});
it('says how long a run took', () => {
  expect([took(at(0), at(0)), took(at(0), at(5)), took(at(0), at(300))].map(text => text.replaceAll('\u00a0', ' '))).toEqual(['< 1 s', '5 s', '5 min']);
});
