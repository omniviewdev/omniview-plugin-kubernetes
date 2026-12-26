import { describe, expect, it } from 'vitest';

import { told } from './differences';
import type { Change, ChangedObject, FieldChange } from './facts';

const field = (path: string, from?: string, to?: string): FieldChange => ({ path, change: 'changed', hidden: from === undefined && to === undefined, from, to });
const moves = field('metadata.namespace', 'staging', 'production');
const one = (name: string, fields: readonly FieldChange[], more: Partial<ChangedObject> = {}): ChangedObject =>
  ({ apiVersion: 'v1', kind: 'Service', name, namespace: 'production', generated: false, fields, more: 0, renamed: false, was: { apiVersion: 'v1', kind: 'Service', name, namespace: 'staging', generated: false }, ...more });
const change = (changed: readonly ChangedObject[], more: Partial<Change> = {}): Change => ({ added: [], removed: [], unknown: [], order: false, more: 0, same: 0, samePlaced: 0, changed, ...more });
const lines = (given: Change) => told(given).rows.map(({ object, field: of }) => `${object.name} ${of?.path ?? ''}`.trim());

describe('one namespace for another one', () => {
  it('is said once, and what differs otherwise too keeps its lines', () => {
    const found = told(change([one('web', [moves, field('spec.replicas', '1', '5')]), one('redis', [moves]), one('api', [moves])]));
    expect(found.moved).toEqual({ from: 'staging', to: 'production', count: 3 });
    expect(found.alike).toBe(2);
    expect(found.change.changed.map(({ name }) => name)).toEqual(['web']);
    expect(found.rows.map(({ field: of, first }) => [of?.path, first])).toEqual([['spec.replicas', true]]);
    // The YAML is still asked for where the object was.
    expect(found.rows[0].before?.namespace).toBe('staging');
  });
  it.each<[string, Change]>([
    ['one goes elsewhere', change([one('web', [moves]), one('redis', [field('metadata.namespace', 'staging', 'cache')])])],
    ['one stays', change([one('web', [moves]), one('redis', [field('spec.replicas', '1', '5')])])],
    ['one is the same', change([one('web', [moves]), one('redis', [moves])], { same: 3, samePlaced: 1 })],
    ['only one side names one', change([one('web', [field('metadata.namespace', undefined, 'production')]), one('redis', [field('metadata.namespace', undefined, 'production')])])],
    ['one is not in the list', change([one('web', [moves]), one('redis', [moves])], { more: 1 })],
    ['nobody is told which', change([one('web', [field('metadata.namespace')]), one('redis', [field('metadata.namespace')])])],
    ['there is only one', change([one('web', [moves])])],
  ])('is said at each when %s', (_, given) => {
    const found = told(given);
    expect(found).toMatchObject({ alike: 0, change: given });
    expect(found.moved).toBeUndefined();
    expect(lines(given)).toContain('web metadata.namespace');
  });
  it('is not all that differs in one with another name, a new generated name or fields beyond the list', () => {
    const was = { apiVersion: 'v1', kind: 'Service', name: 'old', namespace: 'staging', generated: false };
    const given = change([one('named', [moves], { was }), one('rolls', [moves], { renamed: true }), one('long', [moves], { more: 3 }), one('made', [moves], { was: { ...was, name: 'made', generated: true } }), one('plain', [moves])]);
    expect(told(given).alike).toBe(1);
    expect(lines(given)).toEqual(['named metadata.name', 'rolls', 'long', 'made']);
    expect(told(given).rows[0].field).toMatchObject({ from: 'old', to: 'named' });
  });
  it('asks nothing of an object that has none', () => {
    const role = one('role', [field('rules', 'a', 'b')], { namespace: undefined, was: undefined });
    expect(told(change([one('web', [moves]), one('redis', [moves]), role]))).toMatchObject({ moved: { count: 2 }, alike: 2 });
    expect(told(change([one('web', [moves]), one('redis', [moves])], { same: 4 }))).toMatchObject({ moved: { count: 2 }, change: { same: 4 } });
  });
});
