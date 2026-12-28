import { describe, expect, it } from 'vitest';

import { DEPLOYMENT, POD, REPLICA_SET, neighbourhoodOf, referenceOf } from '../history/testing';

import { releaseFact, releaseIn, topOwner } from './release';

// Which release a Pod is of: what makes it, by UID to the top, and the release that renders that. A name on a label is never such a proof.

const RELEASE = 'helm:releases';
const node = (type: string, id: string, depth: number, namespace = 'shop') => ({ reference: referenceOf(type, id, namespace), depth });

describe('the release of a Pod', () => {
  it('is that of the object at the top of what makes it', () => {
    const made = neighbourhoodOf([node(POD, 'web-1-a', 0), node(REPLICA_SET, 'web-1', -1), node(DEPLOYMENT, 'web', -2)], [{ source: 1, target: 0, type: 'owns' }, { source: 2, target: 1, type: 'owns' }]);
    expect(topOwner(made)?.address.id).toBe('web');
    expect(topOwner(neighbourhoodOf([node(POD, 'alone', 0)]))?.address.id).toBe('alone');
  });

  it('is the one that names the object, and none when two do', () => {
    const one = neighbourhoodOf([node(DEPLOYMENT, 'web', 0), node(RELEASE, 'shop-web', 1, 'apps')], [{ source: 0, target: 1, type: 'member_of' }]);
    expect(releaseIn(one)).toEqual({ name: 'shop-web', namespace: 'apps', through: 'Deployment web' });
    const two = neighbourhoodOf([node(DEPLOYMENT, 'web', 0), node(RELEASE, 'a', 1), node(RELEASE, 'b', 1)], [{ source: 0, target: 1, type: 'member_of' }, { source: 0, target: 2, type: 'member_of' }]);
    expect(releaseIn(two)).toBeUndefined();
    expect(releaseIn(neighbourhoodOf([node(DEPLOYMENT, 'web', 0), node(RELEASE, 'a', 1)], [{ source: 0, target: 1, type: 'uses' }]))).toBeUndefined();
  });

  it('is a link when it is proven, and an unverified name that leads to a search when only a label says it', () => {
    const labels = { 'app.kubernetes.io/managed-by': 'Helm', 'app.kubernetes.io/instance': 'web' };
    expect(JSON.stringify(releaseFact({ name: 'web', namespace: 'shop', through: 'Deployment web' }, labels))).toContain('"helm-release"');
    const claimed = JSON.stringify(releaseFact(undefined, labels));
    expect(claimed).toContain('Instance label');
    expect(claimed).toContain('"helm-releases"');
    expect(claimed).not.toContain('"helm-release"');
    expect(releaseFact(undefined, { 'app.kubernetes.io/instance': 'web' })).toBeUndefined();
    expect(releaseFact(undefined, { ...labels, 'app.kubernetes.io/instance': 'Not a name' })).toBeUndefined();
  });
});
