import { expect, it, vi } from 'vitest';

import { known, unknown, type CauseKind, type Member, type ReleaseAct, type ReleaseFacts } from './facts';
import { newIn, waysOut } from './wayOut';

const live = (role: 'error' | 'healthy') => known({ state: { role, label: role }, owned: true });
const workload: Member = { id: 'apps/Deployment//web', ref: { group: 'apps', kind: 'Deployment', name: 'web' }, relation: 'manifest', live: live('error') };
const pod = (name: string, template: number | undefined, role: 'error' | 'healthy' = 'error'): Member => ({ id: `/Pod//${name}`, ref: { group: '', kind: 'Pod', name }, relation: 'controller', owner: workload.id, template, live: live(role) });
const facts = (cause: CauseKind | undefined, pods: readonly Member[], more: Partial<ReleaseFacts> = {}) => ({
  health: known({ word: 'Degraded', title: 'It fails', cause, failing: [pods[0].id, workload.id] }), members: [workload, ...pods], head: { number: 43, status: 'Deployed', change: unknown('Not compared') },
  rollback: { to: 42 }, manager: known({ tools: [], stray: [], of: 1 }), ...more,
}) as unknown as ReleaseFacts;
const act = (more: Partial<ReleaseAct> = {}) => ({ openObject: vi.fn(), rollback: vi.fn(), upgrade: vi.fn(), logs: vi.fn(), link: { object: () => ({ page: 'pod' }) }, ...more }) as unknown as ReleaseAct;
const ids = (of: ReleaseFacts, by = act()) => waysOut(of, by).map(({ id }) => id);

it('dates a cause by the newest revision only where that brought the template of the Pod, and no older Pod fails', () => {
  expect(newIn(facts('image', [pod('a', 43), pod('b', 42, 'healthy')]))).toBe(43);
  expect(newIn(facts('image', [pod('a', 43), pod('b', 42)]))).toBeUndefined();
  expect(newIn(facts('image', [pod('a', 42)]))).toBeUndefined();
  // Which revision it is of is not known.
  expect(newIn(facts('image', [pod('a', undefined)]))).toBeUndefined();
  expect(newIn(facts(undefined, [pod('a', 43)]))).toBeUndefined();
});

it.each([['image', ['rollback', 'values']], ['exit', ['logs', 'open']], ['memory', ['values', 'open']], ['place', ['values', 'open']], ['config', ['open']], [undefined, ['open']]] as const)('offers for %s what fits it', (cause, expected) => {
  expect(ids(facts(cause, [pod('a', 43)]))).toEqual(expected);
});

it('offers for an image that failed before the newest revision only a look at the Pod', () => {
  expect(ids(facts('image', [pod('a', 42)]))).toEqual(['open']);
});

it('opens the workload that names a Secret which is not there, and else the Pod', () => {
  for (const [cause, id] of [['config', workload.id], ['exit', '/Pod//a']] as const) {
    const by = act();
    waysOut(facts(cause, [pod('a', 43)]), by).find(way => way.id === 'open')!.go();
    expect(by.openObject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }));
  }
});

it('offers no write beside a tool that would take it back, and holds writes while an operation has no end', () => {
  const tool = { kind: 'flux', object: { kind: 'HelmRelease', name: 'web' }, objects: 1 };
  expect(ids(facts('image', [pod('a', 43)], { manager: known({ tools: [tool], stray: [], of: 1 }) } as Partial<ReleaseFacts>))).toEqual(['open']);
  const waiting = waysOut(facts('image', [pod('a', 43)], { pending: { stuck: true } } as Partial<ReleaseFacts>), act());
  expect(waiting.map(({ disabledReason }) => disabledReason)).toEqual(['r43 has no result', 'r43 has no result']);
});

it('names no logs of a workload that has the marks of another release', () => {
  const other: Member = { ...workload, live: known({ state: { role: 'error', label: 'Failed' }, owned: false }) } as Member;
  const of = facts('exit', [pod('a', 43)]);
  expect(ids({ ...of, members: of.members.map(item => item.id === other.id ? other : item) })).toEqual(['open']);
});
