import { expect, it } from 'vitest';

import { known, unknown, type HookMember, type ReleaseFacts } from './facts';
import { stagesOf, took } from './stages';

const at = (seconds: number) => new Date(Date.parse('2026-11-04T16:26:20Z') + seconds * 1000).toISOString();
const hook = (name: string, events: readonly string[], own: boolean, weight = 0): HookMember =>
  ({ id: name, ref: { group: 'batch', kind: 'Job', name }, relation: 'hook', revision: 3, live: unknown('Not read'), hook: { events, weight, status: own ? 'Succeeded' : 'Not run', own, stages: Object.fromEntries(events.map(event => [event, own ? 'last' : 'notRun'])), logs: unknown('Not read') } });
const both = ['pre-install', 'pre-upgrade', 'post-install', 'post-upgrade'];

it('counts a hook of two stages once, and puts the hooks in the order in which they run', () => {
  const read = stagesOf({ members: [hook('test', ['test'], false), hook('patch', ['post-upgrade'], true), hook('late', both, true, 5), hook('early', both, true, -5)], head: { number: 3, status: 'Deployed', change: known({}) }, record: { operation: 'upgrade', finished: true } } as unknown as ReleaseFacts);
  expect(read.ran).toBe(3);
  expect(read.hooks.map(({ id }) => id)).toEqual(['early', 'late', 'patch', 'test']);
  expect(read.all).toEqual(['pre-install', 'post-install', 'pre-upgrade', 'post-upgrade', 'test']);
});
it('says how long a run took', () => {
  expect([took(at(0), at(0)), took(at(0), at(5)), took(at(0), at(300))].map(text => text.replaceAll('\u00a0', ' '))).toEqual(['< 1 s', '5 s', '5 min']);
});
