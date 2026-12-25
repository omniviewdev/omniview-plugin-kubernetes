import { describe, expect, it } from 'vitest';

import { paired, refFact, textFact } from './overview';

// The facts of an object are read by their place. A value that grows while the object changes (the replicas of a rollout) must not move its row, nor give it a line of its own that moves the others.

const rows = (replicas: string) => [textFact('replicas', 'Replicas', replicas), textFact('revision', 'Revision', '4'), textFact('history', 'Revision history', '10 revisions'), textFact('cause', 'Change cause', 'rollout', { wide: true }), textFact('deadline', 'Progress deadline', '10 min')];
const places = (replicas: string) => paired(rows(replicas).filter((row) => row !== undefined)).map((row) => [row.id, row.wide === true]);

describe('the facts of a card of two columns', () => {
  it('keep their places and their width whatever the length of a value', () => {
    expect(places('3/3 ready')).toEqual([['replicas', false], ['revision', false], ['history', false], ['deadline', false], ['cause', true]]);
    expect(places('2/3 ready \u00b7 1 unavailable \u00b7 1 updating')).toEqual(places('3/3 ready'));
  });

  it('give a name of another object a line of its own, whatever its length', () => {
    const owner = (name: string) => paired([refFact('owner', 'Controller', { apiVersion: 'apps/v1', kind: 'ReplicaSet', name })!, textFact('qos', 'QoS class', 'Burstable')!]).map((row) => [row.id, row.wide === true]);
    expect(owner('a')).toEqual([['qos', false], ['owner', true]]);
    expect(owner('a-very-long-name-of-a-replica-set-78794c6fd7')).toEqual(owner('a'));
  });
});
