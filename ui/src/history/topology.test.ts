import { describe, expect, it } from 'vitest';

import { COVERAGE, DEPLOYMENT, POD, REPLICA_SET, at, neighbourhoodOf, referenceOf } from './testing';
import { hueOf, lastKnown, sceneOf } from './topology';

// The scene of a neighbourhood: what the canvas draws of what the host read. The object asked about is in the middle, a resource the read could not observe is drawn as the last state recorded, and nothing removed is drawn as there.

const KINDS: Readonly<Record<string, string>> = { [POD]: 'Pod', [REPLICA_SET]: 'ReplicaSet', [DEPLOYMENT]: 'Deployment' };
const kindName = (type: string): string => KINDS[type] ?? type;

const POD_REF = referenceOf(POD, 'web-7d9');
const SET_REF = referenceOf(REPLICA_SET, 'web-7d');
const DEPLOYMENT_REF = referenceOf(DEPLOYMENT, 'web');
const keyOf = (reference: typeof POD_REF): string => JSON.stringify(reference.address);

/** A Pod owned by a ReplicaSet that a Deployment owns: the Pod is the object, the owners are `up`. */
const read = (over: Parameters<typeof neighbourhoodOf>[2] = {}, state: 'live' | 'historical' | 'removed' = 'live') =>
  neighbourhoodOf(
    [
      { reference: POD_REF, depth: 0 },
      { reference: SET_REF, depth: -1 },
      { reference: DEPLOYMENT_REF, depth: -2, state },
    ],
    [
      { source: 1, target: 0, type: 'owns' },
      { source: 2, target: 1, type: 'owns' },
    ],
    over,
  );

describe('the scene of a neighbourhood', () => {
  it('puts the object asked about in the middle and each other resource on the ring of its distance, named in the plugin\'s words', () => {
    const scene = sceneOf(read(), kindName);

    expect(scene.centreId).toBe(keyOf(POD_REF));
    expect(scene.nodes.map((node) => [node.label, node.step, node.state, node.kind])).toEqual([
      ['web-7d9', 0, 'present', POD],
      ['web-7d', 1, 'present', REPLICA_SET],
      ['web', 2, 'present', DEPLOYMENT],
    ]);
    expect(scene.nodes[0]).toMatchObject({ sublabel: 'shop', live: true });
    expect(scene.steps).toBe(2);
    expect(scene.kinds[REPLICA_SET]).toMatchObject({ label: 'ReplicaSet' });
    expect(scene.edges).toEqual([
      expect.objectContaining({ from: keyOf(SET_REF), to: keyOf(POD_REF), label: 'owns', state: 'present' }) as unknown,
      expect.objectContaining({ from: keyOf(DEPLOYMENT_REF), to: keyOf(SET_REF), label: 'owns', state: 'present' }) as unknown,
    ]);
  });

  it('draws a resource that is gone as removed, with its state in two words for the list and no word under its name, and never as present', () => {
    const scene = sceneOf(read({}, 'removed'), kindName);

    expect(scene.nodes[2]).toMatchObject({ state: 'removed', sublabel: 'shop', stateLabel: 'Removed', live: false });
  });

  it('draws a name that is another object now as replaced, in its own word', () => {
    const scene = sceneOf(read({}, 'historical'), kindName);

    expect(scene.nodes[2]).toMatchObject({ state: 'removed', sublabel: 'shop', stateLabel: 'Replaced' });
  });

  it('draws a resource of a population that was not observed as the last state recorded, with its lines, and says the centre is one when it is', () => {
    const unobserved = { ...COVERAGE, partial: true, unobserved: [{ environment: 'env', type: REPLICA_SET, scope: '' }], unobservedTotal: 1 };

    const scene = sceneOf(read({ coverage: unobserved }), kindName);

    expect(scene.nodes[1]).toMatchObject({ state: 'last-seen', sublabel: 'shop', stateLabel: 'Not observed', live: true });
    expect(scene.edges.map((edge) => edge.state)).toEqual(['last-seen', 'last-seen']);
    expect(scene.centreUnobserved).toBe(false);
    expect(sceneOf(read({ coverage: { ...unobserved, unobserved: [{ environment: 'env', type: POD, scope: '' }] } }), kindName).centreUnobserved).toBe(true);
  });

  it('draws a resource that only a relationship names as referred to and not recorded, whatever else is said of it', () => {
    const base = read({ coverage: { ...COVERAGE, partial: true, unobserved: [{ environment: 'env', type: DEPLOYMENT, scope: 'namespace=shop' }], unobservedTotal: 1 } });
    const scene = sceneOf({ ...base, nodes: base.nodes.map((node, index) => (index === 2 ? { ...node, unresolved: true } : node)) }, kindName);

    expect(scene.nodes[2]).toMatchObject({ state: 'unknown', stateLabel: 'Not recorded' });
  });

  it('draws a relationship that ended as removed', () => {
    const scene = sceneOf(neighbourhoodOf([{ reference: POD_REF, depth: 0 }, { reference: SET_REF, depth: -1 }], [{ source: 1, target: 0, type: 'owns', to: at('2026-12-03T00:00:00Z') }]), kindName);

    expect(scene.edges.map((edge) => edge.state)).toEqual(['removed']);
  });

  it('keeps one line for a relationship the host lists twice, and ignores one that names a resource the read does not hold', () => {
    const scene = sceneOf(neighbourhoodOf([{ reference: POD_REF, depth: 0 }, { reference: SET_REF, depth: -1 }], [{ source: 1, target: 0, type: 'owns' }, { source: 1, target: 0, type: 'owns' }, { source: 1, target: 9, type: 'owns' }]), kindName);

    expect(scene.edges).toHaveLength(1);
  });

  it('is one ring and no centre for a read with no resource, and one ring for a lone object', () => {
    expect(sceneOf(neighbourhoodOf([]), kindName)).toMatchObject({ nodes: [], centreId: '', steps: 1 });
    expect(sceneOf(neighbourhoodOf([{ reference: POD_REF, depth: 0 }]), kindName).steps).toBe(1);
  });

  it('gives a kind the same colour every time, from the data palette', () => {
    expect(hueOf(POD)).toBe(hueOf(POD));
    expect(['blue', 'green', 'amber', 'purple', 'cyan']).toContain(hueOf(DEPLOYMENT));
  });
});

describe('the scene at a time nobody observed', () => {
  it('draws what stands as last seen, with its connections dotted, in the words of a node that was not observed, and leaves what is removed or not recorded as it is', () => {
    const scene = lastKnown(sceneOf(read({}, 'removed'), kindName));

    expect(scene.nodes.map((node) => node.state)).toEqual(['last-seen', 'last-seen', 'removed']);
    expect(scene.nodes[0]?.stateLabel).toBe('Not observed');
    expect(scene.edges.map((edge) => edge.state)).toEqual(['last-seen', 'last-seen']);

    const base = read();
    const unresolved = lastKnown(sceneOf({ ...base, nodes: base.nodes.map((node, index) => (index === 2 ? { ...node, unresolved: true } : node)) }, kindName));
    expect(unresolved.nodes[2]).toMatchObject({ state: 'unknown', stateLabel: 'Not recorded' });
  });

  it('keeps the centre, the rings and the kinds of the scene', () => {
    const scene = sceneOf(read(), kindName);

    expect(lastKnown(scene)).toMatchObject({ centreId: scene.centreId, steps: scene.steps, kinds: scene.kinds });
  });
});
