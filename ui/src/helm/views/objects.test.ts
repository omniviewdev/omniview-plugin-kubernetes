import { expect, it } from 'vitest';

import type { Member, ReleaseFacts } from './facts';
import { evidenceOf, issueRoom, nameLines, stateRoom, wordRoom } from './objects';

// As both browsers draw them at 13 px.
const drawn: Record<string, number> = { A: 8.79, B: 8.46, C: 9.45, D: 9.34, E: 7.77, F: 7.63, G: 9.66, H: 9.62, I: 3.44, J: 7.05, K: 8.48, L: 7.31, M: 11.56, N: 9.79, O: 9.9, P: 8.25, Q: 9.9, R: 8.31, S: 8.29, T: 8.35, U: 9.64, V: 8.79, W: 12.34, X: 8.35, Y: 8.64, Z: 8.13, a: 7.33, b: 8.07, c: 7.26, d: 8.07, e: 7.57, f: 4.69, g: 7.92, h: 7.68, i: 3.08, j: 3.08, k: 7.07, l: 3.08, m: 11.3, n: 7.61, o: 7.76, p: 7.92, q: 7.92, r: 4.84, s: 6.8, t: 4.73, u: 7.55, v: 7.24, w: 10.56, x: 7.02, y: 7.24, z: 7.04, 0: 8.13, 1: 6.04, 2: 7.87, 3: 8.27, 4: 8.35, 5: 7.9, 6: 8.11, 7: 7.67, 8: 8.01, 9: 8.11, '.': 3.66, '-': 5.98 };

it('has room for every letter of a kind or a namespace, at every size of text', () => {
  for (const scale of [0.8, 0.9, 1, 1.1, 1.25]) for (const [letter, width] of Object.entries(drawn)) expect(wordRoom(letter.repeat(20), scale), letter).toBeGreaterThanOrEqual(width * 20 * scale);
});

it('gives states the room of the longest, and no less than the usual ones need', () => {
  const saying = (...labels: string[]) => labels.map(label => ({ id: label, relation: 'manifest', ref: { group: '', kind: 'Pod', name: label }, live: { state: 'known', value: { state: { role: 'error', label } } } })) as unknown as readonly Member[];
  expect(stateRoom([], 1)).toBe(168);
  expect(stateRoom(saying('Ready', 'CrashLoopBackOff'), 1)).toBe(168);
  expect(stateRoom(saying('Ready', 'CreateContainerError'), 1)).toBeGreaterThan(168);
  expect(stateRoom(saying('A word that no column has the room for'), 1)).toBe(196);
  expect(stateRoom(saying('Ready'), 1.25)).toBe(205);
});

it('says first whether an owner is the current or the previous one, where there are both', () => {
  const deployment = { id: 'd', relation: 'manifest', ref: { group: 'apps', kind: 'Deployment', name: 'web' }, live: { state: 'known', value: {} } };
  const set = (rollout?: string) => ({ id: 's', relation: 'controller', owner: 'd', template: 2, ref: { group: 'apps', kind: 'ReplicaSet', name: 'web-1' }, live: { state: 'known', value: { rollout } } });
  const pod = { id: 'p', relation: 'controller', owner: 's', ref: { group: '', kind: 'Pod', name: 'web-1-a' }, live: { state: 'known', value: {} } };
  const said = (rollout?: string) => { const members = [deployment, set(rollout), pod] as unknown as readonly Member[], facts = { members, coverage: { revision: 3 } } as unknown as ReleaseFacts; return members.map(member => evidenceOf(member, facts)); };
  expect(said('current')).toEqual(['r3 · manifest', 'current · r2 · Deployment', 'current · r2 · ReplicaSet']);
  expect(said()).toEqual(['r3 · manifest', 'Deployment · r2', 'ReplicaSet · r2']);
});

it('gives issues their place by the names and the width, never by an issue or its age', () => {
  const named = (name: string, live: object = { state: 'unknown' }) => [{ id: name, relation: 'manifest', ref: { group: '', kind: 'PrometheusRule', name }, live }] as unknown as readonly Member[];
  const release = { namespace: 'shop', name: 'omniview-metrics' }, short = 'web', long = 'omniview-metrics-k8s.rules.container-cpu-usage-seconds-total', failing = { state: 'known', value: { state: { role: 'error', label: 'Failed' }, problem: { title: 'Image not pulled', since: '2026-12-29T00:00:00Z' } } };
  // Names that fit leave it all that is free. The table gives it no more than there is.
  expect(issueRoom(named(short), release, 700, 1)).toBe(520);
  // Long ones come first, and leave it more in a wider window.
  const at = (free: number, members = named(long)) => issueRoom(members, release, free, 1);
  expect(at(0)).toBe(72);
  expect(at(766)).toBeGreaterThan(130);
  expect(at(1026)).toBeGreaterThan(at(766));
  // A namespace beside a name is a part of it.
  const away = named(long).map(member => ({ ...member, ref: { ...member.ref, namespace: 'kube-system' } })) as readonly Member[];
  expect(at(766, away)).toBeLessThan(at(766));
  for (const name of [short, long]) expect(issueRoom(named(name, failing), release, 1026, 1)).toBe(issueRoom(named(name), release, 1026, 1));
});

it('judges a name with the few characters that stay of its namespace, and asks for the room of the whole', () => {
  const [judged, asked] = nameLines('web', 'a-very-long-namespace-of-a-team', 1), [same] = nameLines('web', 'dev', 1);
  expect(judged!.extra).toBe(51);
  expect(asked!.extra).toBeGreaterThan(200);
  expect(same!.extra).toBeLessThan(51);
  expect(nameLines('web', undefined, 1, 40)[0]!.extra).toBe(40);
});
