import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { POD_USERS, STORAGE_USERS, usedByPlan, type KindUsedBy } from './plan';
import { POD_TYPE, UP } from './usedBy';

// What a kind's Used by card is for one object: whose users it shows, how far up the history is read, which kinds of user the host must follow and the words it says it in. Pure.

const config = hostRecord({ metadata: { name: 'app', namespace: 'shop', uid: 'cm-uid' } }, 'cm', 'k8s:/configmaps');
const volume = hostRecord({ metadata: { name: 'pv-1' } }, 'pv', 'k8s:/persistentvolumes');

describe('the card of an object that is its own', () => {
  it('reads what makes a Pod, from Pods, and names the object and its namespace', () => {
    const plan = usedByPlan(true, config, { kind: 'ConfigMap', namespace: 'shop' });
    expect(plan).toMatchObject({ up: UP, follows: [POD_TYPE], users: POD_USERS, scope: 'shop', subject: 'this ConfigMap', qualified: false });
    expect(plan?.reference).toBe(config.record.reference);
  });

  it('names its users with their namespace when the object lives in none, and says the cluster is where they are', () => {
    const plan = usedByPlan({ up: 1, follows: ['k8s:/persistentvolumeclaims', 'k8s:/persistentvolumes'], users: STORAGE_USERS }, volume, { kind: 'StorageClass', namespace: undefined });
    expect(plan).toMatchObject({ up: 1, follows: ['k8s:/persistentvolumeclaims', 'k8s:/persistentvolumes'], users: STORAGE_USERS, scope: 'this cluster', subject: 'this StorageClass', qualified: true });
  });

  it('is nothing for a kind that has no card, and for an object the page has not read', () => {
    expect(usedByPlan(undefined, config, { kind: 'ConfigMap', namespace: 'shop' })).toBeUndefined();
    expect(usedByPlan(true, undefined, { kind: 'ConfigMap', namespace: 'shop' })).toBeUndefined();
  });
});

describe('the card of the object another is bound to', () => {
  const of: KindUsedBy['of'] = () => ({ type: 'k8s:/persistentvolumeclaims', name: 'data', namespace: 'shop', uid: 'claim-uid', subject: 'claim shop/data' });

  it('reads the history for that object: the same provider and authority, its type, its namespace, its name and its incarnation', () => {
    const plan = usedByPlan({ of }, volume, { kind: 'PersistentVolume', namespace: undefined });
    expect(plan).toMatchObject({ scope: 'shop', subject: 'claim shop/data', qualified: false });
    expect(plan?.reference).toEqual({
      address: { provider: 'kubernetes', authority: 'local:test', type: 'k8s:/persistentvolumeclaims', scope: [{ dimension: 'namespace', value: 'shop' }], id: 'data' },
      incarnation: 'claim-uid',
    });
    // The page's own reference is not touched.
    expect(volume.record.reference.address.type).toBe('k8s:/persistentvolumes');
  });

  it('names no incarnation when the object does not say one', () => {
    const plan = usedByPlan({ of: () => ({ type: 'k8s:/persistentvolumeclaims', name: 'data', namespace: 'shop', subject: 'claim shop/data' }) }, volume, { kind: 'PersistentVolume', namespace: undefined });
    expect(plan?.reference).not.toHaveProperty('incarnation');
  });

  it('is nothing for an object that is bound to none', () => {
    expect(usedByPlan({ of: () => undefined }, volume, { kind: 'PersistentVolume', namespace: undefined })).toBeUndefined();
  });
});
