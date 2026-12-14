import { describe, expect, it } from 'vitest';

import { rowOf, rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { replicaSetDefinition } from './definition';
import { replicaSetOverview } from './detail';

// The page of a ReplicaSet, from the mock's `OVERVIEW.ReplicaSet` (MOCK k8s-resource-definitions.js): the facts are the API's and the words are the mock's. The inputs are the smallest objects that say each case.

const record = (object: unknown) => hostRecord(object, undefined, replicaSetDefinition.type);
const overview = (object: unknown) => replicaSetOverview(record(object));

const owned = {
  metadata: {
    name: 'cart-api-86bf766589',
    namespace: 'checkout',
    creationTimestamp: '2026-11-16T19:54:00Z',
    annotations: { 'deployment.kubernetes.io/revision': '3' },
    ownerReferences: [
      { kind: 'ConfigMap', name: 'other' },
      { kind: 'Deployment', name: 'cart-api', controller: true },
    ],
  },
  spec: {
    replicas: 3,
    selector: { matchLabels: { app: 'cart-api' } },
    template: { spec: { serviceAccountName: 'cart' } },
  },
  status: { replicas: 3, readyReplicas: 2, availableReplicas: 2 },
};

describe('a ReplicaSet its Deployment owns', () => {
  it("says the list's word, the ready count of the desired (the Replicas row), and the age the object counts from", () => {
    const page = overview(owned);
    expect(page.state).toEqual({ word: 'Partially ready', role: 'attention' });
    expect(rowOf(page, 'Replicas')).toBe('2/3 ready');
    expect(page.createdAt).toBe(Date.parse('2026-11-16T19:54:00Z'));
  });

  it("has each row in the mock's order, naming the controlling owner as an object of the ReplicaSet's namespace", () => {
    const page = overview(owned);
    expect(rowsOf(page)).toEqual([
      ['Replicas', '2/3 ready'],
      ['Owner', 'Deployment cart-api'],
      ['Revision', '3'],
      ['Service account', 'cart'],
      ['Selector', 'app=cart-api'],
    ]);
    expect(page.details[1]?.value).toEqual({
      kind: 'ref',
      ref: { kind: 'Deployment', name: 'cart-api', namespace: 'checkout' },
      text: 'Deployment cart-api',
    });
    expect(page.details.filter((fact) => fact.wide === true).map((fact) => fact.label)).toEqual(['Selector']);
  });
});

describe('a ReplicaSet that states less', () => {
  it('has no Owner row without a controlling owner, and no Revision row without the annotation', () => {
    const { ownerReferences: _, annotations: __, ...metadata } = owned.metadata;
    expect(rowsOf(overview({ ...owned, metadata })).map(([label]) => label)).toEqual(['Replicas', 'Service account', 'Selector']);
    const unowned = { ...owned.metadata, ownerReferences: [{ kind: 'ConfigMap', name: 'other' }] };
    expect(rowsOf(overview({ ...owned, metadata: unowned })).map(([label]) => label)).not.toContain('Owner');
  });

  it('has no Replicas row and no state where the object states no counts', () => {
    const { status: _, ...unreported } = owned;
    const page = overview(unreported);
    expect(rowOf(page, 'Replicas')).toBeUndefined();
    expect(page.state).toBeUndefined();
  });

  it('does not throw on a body that is not a ReplicaSet', () => {
    expect(overview(null).details).toEqual([]);
  });
});

describe('the conditions', () => {
  it('has the conditions the status states, as the object states them', () => {
    const conditions = [{ type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate' }];
    const page = overview({ ...owned, status: { ...owned.status, conditions } });
    expect(page.conditions.map((row) => [row.type, row.status, row.reason])).toEqual([['ReplicaFailure', 'True', 'FailedCreate']]);
  });
});
