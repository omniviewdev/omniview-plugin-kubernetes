import { describe, expect, it } from 'vitest';

import { COVERAGE, COMPLETE, CONFIG_MAP, DEPLOYMENT, POD, REPLICA_SET, neighbourhoodOf, referenceOf } from '../history/testing';

import { usedByOf } from './usedBy';

// What uses an object, from the one answer the host's history gives: the Pods grouped under what makes them, a workload that says it in its template, and how far the answer is to be trusted. The answers are built the way the host's are: the first
// node is the object, `depth` is signed, and an edge of `owns` reads from the maker to what it makes.

const SECRET = 'k8s:/secrets';
const INGRESS = 'k8s:networking.k8s.io/ingresses';
const JOB = 'k8s:batch/jobs';
const CRON_JOB = 'k8s:batch/cronjobs';

const used = referenceOf(CONFIG_MAP, 'app-config');
const node = (type: string, id: string, depth: number, namespace = 'shop') => ({ reference: referenceOf(type, id, namespace), depth });

describe('a Deployment that uses the object', () => {
  // [0] the ConfigMap, [1] and [2] the Pods, [3] their ReplicaSet, [4] the Deployment that makes it.
  const nodes = [{ reference: used, depth: 0 }, node(POD, 'api-7d9-a', -1), node(POD, 'api-7d9-b', -1), node(REPLICA_SET, 'api-7d9', -2), node(DEPLOYMENT, 'api', -1)];
  const owners = [
    { source: 3, target: 1, type: 'owns' },
    { source: 3, target: 2, type: 'owns' },
    { source: 4, target: 3, type: 'owns' },
  ];

  it('is one row, with the number of its Pods that use it, however many edges say it', () => {
    const read = neighbourhoodOf(nodes, [
      { source: 1, target: 0, type: 'uses' },
      { source: 2, target: 0, type: 'uses' },
      { source: 4, target: 0, type: 'uses' },
      ...owners,
    ]);
    expect(usedByOf(read)).toEqual({ users: [{ id: read.nodes[4]?.resource.addressKey, type: DEPLOYMENT, name: 'api', namespace: 'shop', pods: 2, own: true, uses: [] }], unobserved: false, cut: false });
  });

  it('is one row when only its Pods say they use the object: its template does not, and the Pods are what make it a user', () => {
    const read = neighbourhoodOf(nodes, [
      { source: 1, target: 0, type: 'uses' },
      { source: 2, target: 0, type: 'uses' },
      ...owners,
    ]);
    expect(usedByOf(read).users).toMatchObject([{ type: DEPLOYMENT, name: 'api', pods: 2, own: false }]);
  });

  it('is one row with no Pods when it says so in its template and has none running', () => {
    const read = neighbourhoodOf([{ reference: used, depth: 0 }, node(DEPLOYMENT, 'api', -1)], [{ source: 1, target: 0, type: 'uses' }]);
    expect(usedByOf(read).users).toMatchObject([{ type: DEPLOYMENT, name: 'api', pods: 0, own: true }]);
  });

  it('stops at the ReplicaSet when the read does not hold the Deployment above it', () => {
    const read = neighbourhoodOf(nodes.slice(0, 4), [{ source: 1, target: 0, type: 'uses' }, { source: 2, target: 0, type: 'uses' }, owners[0]!, owners[1]!]);
    expect(usedByOf(read).users).toMatchObject([{ type: REPLICA_SET, name: 'api-7d9', pods: 2, own: false }]);
  });
});

describe('how an object is used', () => {
  const nodes = [{ reference: used, depth: 0 }, node(POD, 'api-7d9-a', -1), node(POD, 'api-7d9-b', -1), node(REPLICA_SET, 'api-7d9', -2), node(DEPLOYMENT, 'api', -1)];
  const owners = [
    { source: 3, target: 1, type: 'owns' },
    { source: 3, target: 2, type: 'owns' },
    { source: 4, target: 3, type: 'owns' },
  ];

  it('says each way once for the Deployment, in the order a person reads them, whichever Pod or template said it first', () => {
    const read = neighbourhoodOf(nodes, [
      { source: 1, target: 0, type: 'uses', label: 'reads variables from' },
      { source: 1, target: 0, type: 'uses', label: 'mounts' },
      { source: 2, target: 0, type: 'uses', label: 'mounts' },
      { source: 4, target: 0, type: 'uses', label: 'pulls images with' },
      ...owners,
    ]);
    const [api] = usedByOf(read).users;
    expect(api).toMatchObject({ name: 'api', pods: 2, own: true, uses: ['mounts', 'reads variables from', 'pulls images with'] });
  });

  it('counts a Pod once however many ways it uses the object', () => {
    const read = neighbourhoodOf(nodes, [
      { source: 1, target: 0, type: 'uses', label: 'mounts' },
      { source: 1, target: 0, type: 'uses', label: 'reads variables from' },
      ...owners,
    ]);
    expect(usedByOf(read).users).toMatchObject([{ name: 'api', pods: 1 }]);
  });

  it('says nothing of a use declared with no word of its own, or with the generic one, and puts a way it does not know after the ones it does', () => {
    const read = neighbourhoodOf(nodes, [
      { source: 1, target: 0, type: 'uses' },
      { source: 2, target: 0, type: 'uses', label: 'uses' },
      { source: 4, target: 0, type: 'uses', label: 'signs with' },
      { source: 4, target: 0, type: 'uses', label: 'runs as' },
      ...owners,
    ]);
    expect(usedByOf(read).users[0]?.uses).toEqual(['runs as', 'signs with']);
  });

  it('says how a Pod uses a class it names in the words of the plugin, before what it mounts', () => {
    const read = neighbourhoodOf(nodes, [
      { source: 1, target: 0, type: 'uses', label: 'mounts' },
      { source: 1, target: 0, type: 'uses', label: 'runs with' },
      { source: 1, target: 0, type: 'uses', label: 'takes its priority from' },
      ...owners,
    ]);
    expect(usedByOf(read).users[0]?.uses).toEqual(['takes its priority from', 'runs with', 'mounts']);
  });
});

describe('what has no maker in the read', () => {
  it('is a row of its own for a Pod that nothing makes', () => {
    const read = neighbourhoodOf([{ reference: used, depth: 0 }, node(POD, 'debug', -1)], [{ source: 1, target: 0, type: 'uses' }]);
    expect(usedByOf(read).users).toMatchObject([{ type: POD, name: 'debug', pods: 0, own: true }]);
  });

  it('is a row of its own for what is no workload, such as an Ingress that names a Secret', () => {
    const read = neighbourhoodOf([{ reference: referenceOf(SECRET, 'shop-tls'), depth: 0 }, node(INGRESS, 'shop', -1)], [{ source: 1, target: 0, type: 'uses' }]);
    expect(usedByOf(read).users).toMatchObject([{ type: INGRESS, name: 'shop', pods: 0, own: true }]);
  });
});

describe('a CronJob', () => {
  it('is one row for the Pods of all its Jobs, however many Jobs ran', () => {
    const read = neighbourhoodOf(
      [{ reference: used, depth: 0 }, node(POD, 'nightly-1-a', -1), node(POD, 'nightly-2-a', -1), node(JOB, 'nightly-1', -2), node(JOB, 'nightly-2', -2), node(CRON_JOB, 'nightly', -3)],
      [
        { source: 1, target: 0, type: 'uses' },
        { source: 2, target: 0, type: 'uses' },
        { source: 3, target: 1, type: 'owns' },
        { source: 4, target: 2, type: 'owns' },
        { source: 5, target: 3, type: 'owns' },
        { source: 5, target: 4, type: 'owns' },
      ],
    );
    expect(usedByOf(read).users).toMatchObject([{ type: CRON_JOB, name: 'nightly', pods: 2, own: false }]);
  });
});

describe('several users', () => {
  it('stand in the order of their names, and a user in another namespace says where it is', () => {
    const read = neighbourhoodOf([{ reference: used, depth: 0 }, node(DEPLOYMENT, 'worker', -1), node(DEPLOYMENT, 'api', -1), node(POD, 'debug', -1, 'ops')], [
      { source: 1, target: 0, type: 'uses' },
      { source: 2, target: 0, type: 'uses' },
      { source: 3, target: 0, type: 'uses' },
    ]);
    expect(usedByOf(read).users.map(({ name, namespace }) => `${namespace}/${name}`)).toEqual(['shop/api', 'ops/debug', 'shop/worker']);
  });

  it('are none when nothing uses the object', () => {
    expect(usedByOf(neighbourhoodOf([{ reference: used, depth: 0 }]))).toEqual({ users: [], unobserved: false, cut: false });
  });
});

describe('what is not a use', () => {
  it('is ignored: another relationship, an edge that does not end at the object, a self edge and an edge to a node the read lacks', () => {
    const read = neighbourhoodOf([{ reference: used, depth: 0 }, node(DEPLOYMENT, 'api', -1), node(POD, 'api-7d9-a', -2)], [
      { source: 1, target: 0, type: 'selects' },
      { source: 2, target: 1, type: 'uses' },
      { source: 0, target: 0, type: 'uses' },
      { source: 9, target: 0, type: 'uses' },
    ]);
    expect(usedByOf(read).users).toEqual([]);
  });

  it('does not loop on makers that make each other', () => {
    const read = neighbourhoodOf([{ reference: used, depth: 0 }, node(POD, 'a', -1), node(REPLICA_SET, 'b', -2)], [
      { source: 1, target: 0, type: 'uses' },
      { source: 2, target: 1, type: 'owns' },
      { source: 1, target: 2, type: 'owns' },
    ]);
    expect(usedByOf(read).users).toHaveLength(1);
  });
});

describe('how far the answer is to be trusted', () => {
  it('says that a population was not observed, and that a bound cut the answer, and each on its own', () => {
    const edges = [{ source: 1, target: 0, type: 'uses' }];
    const nodes = [{ reference: used, depth: 0 }, node(DEPLOYMENT, 'api', -1)];
    expect(usedByOf(neighbourhoodOf(nodes, edges, { coverage: { ...COVERAGE, partial: true } }))).toMatchObject({ unobserved: true, cut: false });
    expect(usedByOf(neighbourhoodOf(nodes, edges, { truncation: { truncated: true, causes: ['nodes'] } }))).toMatchObject({ unobserved: false, cut: true });
    expect(usedByOf(neighbourhoodOf(nodes, edges, { truncation: COMPLETE }))).toMatchObject({ unobserved: false, cut: false });
    // The read stops at the depth it asked for: more beyond it is not users missing, and it is the only cause that is no cut.
    expect(usedByOf(neighbourhoodOf(nodes, edges, { truncation: { truncated: true, causes: ['depth'] } }))).toMatchObject({ cut: false });
    expect(usedByOf(neighbourhoodOf(nodes, edges, { truncation: { truncated: true, causes: ['depth', 'fanOut'] } }))).toMatchObject({ cut: true });
  });

  it('says so for an answer that names nothing too', () => {
    expect(usedByOf({ nodes: [], edges: [], coverage: { ...COVERAGE, partial: true }, truncation: COMPLETE })).toEqual({ users: [], unobserved: true, cut: false });
  });
});
