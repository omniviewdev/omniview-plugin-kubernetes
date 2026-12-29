import { expect, it } from 'vitest';

import type { Member } from './facts';
import { stateRoom, wordRoom } from './objects';

// As both browsers draw them at 13 px.
const drawn: Record<string, number> = { A: 8.79, B: 8.46, C: 9.45, D: 9.34, E: 7.77, F: 7.63, G: 9.66, H: 9.62, I: 3.44, J: 7.05, K: 8.48, L: 7.31, M: 11.56, N: 9.79, O: 9.9, P: 8.25, Q: 9.9, R: 8.31, S: 8.29, T: 8.35, U: 9.64, V: 8.79, W: 12.34, X: 8.35, Y: 8.64, Z: 8.13, a: 7.33, b: 8.07, c: 7.26, d: 8.07, e: 7.57, f: 4.69, g: 7.92, h: 7.68, i: 3.08, j: 3.08, k: 7.07, l: 3.08, m: 11.3, n: 7.61, o: 7.76, p: 7.92, q: 7.92, r: 4.84, s: 6.8, t: 4.73, u: 7.55, v: 7.24, w: 10.56, x: 7.02, y: 7.24, z: 7.04, 0: 8.13, 1: 6.04, 2: 7.87, 3: 8.27, 4: 8.35, 5: 7.9, 6: 8.11, 7: 7.67, 8: 8.01, 9: 8.11 };

it('has room for every letter of a kind or a namespace, at every size of text', () => {
  for (const scale of [0.8, 0.9, 1, 1.1, 1.25]) for (const [letter, width] of Object.entries(drawn)) expect(wordRoom(letter.repeat(20), scale), letter).toBeGreaterThanOrEqual(width * 20 * scale);
});

it('gives states the room of the longest, and no less than the usual ones need', () => {
  const saying = (...labels: string[]) => labels.map(label => ({ id: label, relation: 'manifest', ref: { group: '', kind: 'Pod', name: label }, live: { state: 'known', value: { state: { role: 'error', label } } } })) as unknown as readonly Member[];
  expect(stateRoom([], 1)).toBe(168);
  expect(stateRoom(saying('Ready', 'CrashLoopBackOff'), 1)).toBe(168);
  expect(stateRoom(saying('Ready', 'CreateContainerError'), 1)).toBe(177);
  expect(stateRoom(saying('A word that no column has the room for'), 1)).toBe(196);
  expect(stateRoom(saying('Ready'), 1.25)).toBe(205);
});
