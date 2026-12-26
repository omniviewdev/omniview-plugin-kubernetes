import { expect, it, vi } from 'vitest';

import { known, unknown, type CauseKind, type Member, type ReleaseAct, type ReleaseFacts } from './facts';
import { newIn, waysOut } from './wayOut';

const BAD = 'shop.example.com/web:43';
const live = (role: 'error' | 'healthy') => known({ state: { role, label: role }, owned: true, pod: { ready: role === 'healthy' }, facts: role === 'error' ? [{ label: 'Image', value: BAD }] : undefined });
const workloadOf = (name: string): Member => ({ id: `apps/Deployment//${name}`, ref: { group: 'apps', kind: 'Deployment', name }, relation: 'manifest', live: live('error') });
const workload = workloadOf('web');
const pod = (name: string, template: number | undefined, role: 'error' | 'healthy' = 'error', owner = workload.id): Member => ({ id: `/Pod//${name}`, ref: { group: '', kind: 'Pod', name }, relation: 'controller', owner, template, live: live(role) });
const changed = (from: string, to = BAD, against = 42) => known({ against, fields: [{ field: 'image', label: 'Image', from: { text: from }, to: { text: to } }], values: unknown('') });
const newImage = changed('shop.example.com/web:42');
const facts = (cause: CauseKind | undefined, pods: readonly Member[], more: object = {}) => ({
  health: known({ word: 'Degraded', title: 'It fails', cause, failing: [pods[0].id, workload.id] }), members: [workload, ...pods], head: { number: 43, status: 'Deployed', change: newImage },
  pods: known({ total: pods.length, ready: 0, more: 0 }), rollback: { to: 42 }, manager: known({ tools: [], stray: [], of: 1 }), ...more,
}) as unknown as ReleaseFacts;
const head = (change: unknown) => ({ head: { number: 43, status: 'Deployed', change } });
const act = (more: Partial<ReleaseAct> = {}) => ({ openObject: vi.fn(), rollback: vi.fn(), upgrade: vi.fn(), logs: vi.fn(), link: { object: () => ({ page: 'pod' }) }, ...more }) as unknown as ReleaseAct;
const ids = (of: ReleaseFacts, by = act()) => waysOut(of, by).map(({ id }) => id);

it('dates a cause by the newest revision where that brought the image and none of its Pods serves', () => {
  expect(newIn(facts('image', [pod('a', 43), pod('b', 42, 'healthy')]))).toBe(43);
  expect(newIn(facts('exit', [pod('a', 43)]))).toBe(43);
  // Another workload of the same revision says nothing about this one.
  expect(newIn(facts('image', [pod('a', 43), pod('b', 43, 'healthy', 'apps/Deployment//api')], { members: [workload, workloadOf('api'), pod('a', 43), pod('b', 43, 'healthy', 'apps/Deployment//api')] }))).toBe(43);
});

it.each([
  ['two Pods of the same revision serve, as after a new node', facts('image', [pod('a', 43), pod('b', 43, 'healthy'), pod('c', 43, 'healthy')])],
  ['an older Pod fails too', facts('image', [pod('a', 43), pod('b', 42)])],
  ['the Pod is of an older revision', facts('image', [pod('a', 42)])],
  ['nobody knows of which revision the Pod is', facts('image', [pod('a', undefined)])],
  ['the revision before had the same image', facts('image', [pod('a', 43)], head(known({ against: 42, fields: [], values: unknown('') })))],
  ['it changed another image', facts('image', [pod('a', 43)], head(changed('sidecar:1', 'sidecar:2')))],
  ['nobody compared it', facts('image', [pod('a', 43)], head(unknown('Not compared')))],
  ['some Pods are not listed', facts('image', [pod('a', 43)], { pods: known({ total: 45, ready: 3, more: 25 }) })],
  ['a node is full', facts('place', [pod('a', 43)])],
  ['a Secret is missing', facts('config', [pod('a', 43)])],
])('blames no revision where %s', (_, of) => {
  expect(newIn(of)).toBeUndefined();
  expect(ids(of)).not.toContain('rollback');
});

it.each([['image', ['rollback', 'values'], ['logs', 'values']], ['exit', ['rollback', 'logs'], ['logs', 'values']], ['memory', ['values', 'open'], ['values', 'open']], ['place', ['values', 'open'], ['values', 'open']], ['config', ['open'], ['open']], [undefined, ['open'], ['open']]] as const)('offers for %s what fits it, with and without the proof', (cause, proven, unproven) => {
  expect(ids(facts(cause, [pod('a', 43)]))).toEqual(proven);
  expect(ids(facts(cause, [pod('a', 43), pod('b', 43, 'healthy')]))).toEqual(unproven);
});

it('offers no way back to a revision that was not compared', () => {
  expect(ids(facts('image', [pod('a', 43)], { rollback: { to: 41 } }))).toEqual(['logs', 'values']);
});

it('leads from the Pod in the title to what that belongs to, where two workloads fail', () => {
  const api = workloadOf('api'), failing = pod('a', 43, 'error', api.id);
  for (const [cause, way] of [['exit', 'logs'], ['config', 'open']] as const) {
    const by = act();
    waysOut(facts(cause, [failing], { members: [workload, api, failing] }), by).find(({ id }) => id === way)!.go();
    expect(way === 'logs' ? by.logs : by.openObject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: api.id }));
  }
});

it('opens the workload that names a Secret which is not there, and else the Pod', () => {
  for (const [cause, id] of [['config', workload.id], ['memory', '/Pod//a']] as const) {
    const by = act();
    waysOut(facts(cause, [pod('a', 43)]), by).find(way => way.id === 'open')!.go();
    expect(by.openObject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }));
  }
});

it('offers no write beside a tool that would take it back, and holds writes while an operation has no end', () => {
  const tool = { kind: 'flux', object: { kind: 'HelmRelease', name: 'web' }, objects: 1 };
  expect(ids(facts('image', [pod('a', 43)], { manager: known({ tools: [tool], stray: [], of: 1 }) }))).toEqual(['logs', 'open']);
  const waiting = waysOut(facts('image', [pod('a', 43)], { pending: { stuck: true } }), act());
  expect(waiting.map(({ disabledReason }) => disabledReason)).toEqual(['r43 has no result', 'r43 has no result']);
});

it('names no logs of a workload that has the marks of another release', () => {
  const other: Member = { ...workload, live: known({ state: { role: 'error', label: 'Failed' }, owned: false, pod: { ready: false } }) } as Member;
  const of = facts('exit', [pod('a', 43)]);
  expect(ids({ ...of, members: of.members.map(item => item.id === other.id ? other : item) })).toEqual(['rollback']);
});
