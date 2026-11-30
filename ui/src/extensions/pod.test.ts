import { podActions, podOverview, podTabs } from '@omniviewdev/kubernetes-extension-points';
import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';
import { toPodDetail } from '../pod/data/object';

import { locateObject } from './object';
import { podFacts, podPlacement, podSectionFacts } from './pod';

// The facts the Pod points publish are the contract (`ui/extension-points/index.ts`), and this is what holds the builder to it: the facts of a whole Pod, each rule that leaves one out, and the three ways the same Pod is placed.

const identity = { name: 'api-7d9c6b5f4-x2x8q', namespace: 'shop', uid: 'uid-1' };
const SECRET = 'hunter2-never-published';

/** A Pod as a cluster serves it, with everything the facts read and several things they must never publish. */
const whole = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    ...identity,
    labels: {
      'app.kubernetes.io/name': 'api',
      'app.kubernetes.io/instance': 'guestbook',
      'app.kubernetes.io/version': '1.4.2',
      'app.kubernetes.io/component': 'backend',
      'app.kubernetes.io/part-of': 'shop',
      'app.kubernetes.io/managed-by': 'Helm',
      'extensions.omniview.dev/managed-by': 'operator',
      team: SECRET,
    },
    annotations: {
      'kubectl.kubernetes.io/default-container': 'web',
      'kubectl.kubernetes.io/last-applied-configuration': `{"data":"${SECRET}"}`,
      'example.com/other': SECRET,
    },
    ownerReferences: [
      { kind: 'ReplicaSet', name: 'api-7d9c6b5f4', controller: false },
      { kind: 'ReplicaSet', name: 'api-7d9c6b5f4', controller: true },
    ],
  },
  spec: {
    nodeName: 'node-a',
    serviceAccountName: 'api-sa',
    containers: [
      { name: 'web', image: 'example/web', env: [{ name: 'TOKEN', value: SECRET }] },
      { name: 'sidecar', image: 'example/sidecar' },
    ],
    initContainers: [{ name: 'migrate' }],
  },
  status: {
    phase: 'Running',
    podIP: '10.1.2.3',
    containerStatuses: [
      { name: 'web', restartCount: 2, ready: true, state: { running: {} } },
      { name: 'sidecar', restartCount: 1, ready: true, state: { running: {} } },
    ],
  },
};

const facts = (object: unknown, capabilities?: readonly string[]) =>
  podFacts(toPodDetail(object), capabilities);
/** The Pod with `change` applied to its metadata, spec or status. */
const changed = (
  part: 'metadata' | 'spec' | 'status',
  change: Record<string, unknown>,
  base: typeof whole = whole,
) => ({ ...base, [part]: { ...base[part], ...change } });

describe('podFacts', () => {
  it('publishes what the Pod says of itself and of its connection, and nothing else of it', () => {
    const published = facts(whole, ['argo', 'metrics']);
    expect(published).toEqual({
      name: identity.name,
      namespace: 'shop',
      uid: 'uid-1',
      phase: 'Running',
      status: 'Running',
      node: 'node-a',
      podIP: '10.1.2.3',
      ownerKind: 'ReplicaSet',
      ownerName: 'api-7d9c6b5f4',
      serviceAccount: 'api-sa',
      containers: ['web', 'sidecar'],
      restarts: 3,
      labelKeys: [
        'app.kubernetes.io/component',
        'app.kubernetes.io/instance',
        'app.kubernetes.io/managed-by',
        'app.kubernetes.io/name',
        'app.kubernetes.io/part-of',
        'app.kubernetes.io/version',
        'extensions.omniview.dev/managed-by',
        'team',
      ],
      appName: 'api',
      appInstance: 'guestbook',
      appVersion: '1.4.2',
      appComponent: 'backend',
      appPartOf: 'shop',
      appManagedBy: 'Helm',
      managedBy: 'operator',
      defaultContainer: 'web',
      capabilities: ['argo', 'metrics'],
    });
    // The values of every other label, every other annotation, the environment and the images are never in a fact.
    expect(JSON.stringify(published)).not.toContain(SECRET);
    expect(JSON.stringify(published)).not.toContain('example/web');
  });

  it('keeps every fact the host takes: a string, a finite number or a list of strings, each declared by the point, and the three of the identity always', () => {
    const published = facts(whole, ['argo']) ?? {};
    const declared = podTabs.protocol.fields as Record<string, 'string' | 'number' | 'list'>;
    for (const [fact, value] of Object.entries(published)) {
      expect(Object.keys(declared), fact).toContain(fact);
      expect(typeof value === 'number' ? 'number' : Array.isArray(value) ? 'list' : 'string').toBe(
        declared[fact],
      );
    }
    // Every declared fact is published for a Pod that has them all: a fact that is declared and never made would be a promise the plugin does not keep.
    expect(Object.keys(published).sort()).toEqual(Object.keys(declared).sort());
    expect(Object.keys(podActions.protocol.fields)).toEqual(Object.keys(declared));
    // No fact is `undefined`: the host takes an absent fact and refuses an undefined one.
    expect(Object.values(published)).not.toContain(undefined);
  });

  it('has no owner for a Pod with no controller, and none for an owner that lacks its kind or its name', () => {
    for (const ownerReferences of [
      undefined,
      [],
      [{ kind: 'ReplicaSet', name: 'api', controller: false }],
      [{ kind: 'ReplicaSet', controller: true }],
      [{ name: 'api', controller: true }],
    ]) {
      const published = facts(changed('metadata', { ownerReferences }));
      expect(published, JSON.stringify(ownerReferences)).toBeDefined();
      expect(published).not.toHaveProperty('ownerKind');
      expect(published).not.toHaveProperty('ownerName');
    }
  });

  it('publishes up to 64 containers whole and none at all beyond, never a cut list; an over-long name is no fact either', () => {
    const named = (count: number, name = (index: number) => `c${index}`) =>
      Array.from({ length: count }, (_, index) => ({ name: name(index) }));
    expect(facts(changed('spec', { containers: named(64) }))?.containers).toHaveLength(64);
    expect(facts(changed('spec', { containers: named(65) }))).not.toHaveProperty('containers');
    expect(
      facts(changed('spec', { containers: named(1, () => 'x'.repeat(256)) }))?.containers,
    ).toHaveLength(1);
    expect(
      facts(changed('spec', { containers: named(1, () => 'x'.repeat(257)) })),
    ).not.toHaveProperty('containers');
    // A container that has no name is a name the Pod does not hold: the list is not said whole, so it is not said.
    expect(
      facts(changed('spec', { containers: [{ name: 'web' }, {}] })),
    ).not.toHaveProperty('containers');
    // The rest of the Pod is still published: one list that cannot be said whole costs that fact and no other.
    expect(facts(changed('spec', { containers: named(65) }))?.node).toBe('node-a');
  });

  it('says no label key for a Pod with no labels, only the key of the labels a Pod has, and nothing of a value but the recommended six and the manager', () => {
    const bare = facts(changed('metadata', { labels: undefined }));
    expect(bare?.labelKeys).toEqual([]);
    for (const fact of [
      'appName',
      'appInstance',
      'appVersion',
      'appComponent',
      'appPartOf',
      'appManagedBy',
      'managedBy',
    ]) {
      expect(bare, fact).not.toHaveProperty(fact);
    }
    // An empty value is no value, and a key that only looks like a recommended label is only a key.
    const odd = facts(
      changed('metadata', {
        labels: { 'app.kubernetes.io/instance': '', 'app.kubernetes.io/Name': 'x' },
      }),
    );
    expect(odd).not.toHaveProperty('appInstance');
    expect(odd).not.toHaveProperty('appName');
    expect(odd?.labelKeys).toEqual(['app.kubernetes.io/Name', 'app.kubernetes.io/instance']);
  });

  it('publishes the label keys whole or not at all: 64 keys are published and 65 are not', () => {
    const labels = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, 'v']));
    expect(facts(changed('metadata', { labels: labels(64) }))?.labelKeys).toHaveLength(64);
    expect(facts(changed('metadata', { labels: labels(65) }))).not.toHaveProperty('labelKeys');
  });

  it('leaves out what is not known yet, and makes up nothing: a Pod that is waiting for a node has a phase and a status and no node, address or restart count', () => {
    const waiting = facts({
      kind: 'Pod',
      metadata: identity,
      spec: { containers: [{ name: 'web' }] },
      status: { phase: 'Pending' },
    });
    expect(waiting).toEqual({
      ...identity,
      phase: 'Pending',
      status: 'Pending',
      containers: ['web'],
      labelKeys: [],
    });
    // A Pod that says nothing at all of itself is only its identity.
    expect(facts({ metadata: identity })).toEqual({ ...identity, labelKeys: [] });
  });

  it('has the status word of kubectl, not the phase, and a restart count only when every container has said its own', () => {
    const crashing = facts(
      changed('status', {
        containerStatuses: [
          { name: 'web', restartCount: 7, state: { waiting: { reason: 'CrashLoopBackOff' } } },
          { name: 'sidecar', restartCount: 0, state: { running: {} } },
        ],
      }),
    );
    expect([crashing?.phase, crashing?.status, crashing?.restarts]).toEqual([
      'Running',
      'CrashLoopBackOff',
      7,
    ]);
    const unreported = facts(
      changed('status', {
        containerStatuses: [{ name: 'web', state: { running: {} } }],
      }),
    );
    expect(unreported).not.toHaveProperty('restarts');
    // A count that is not a whole number of at least zero is not a count.
    for (const restartCount of [-1, 1.5, 2 ** 53]) {
      const odd = facts(
        changed('status', {
          containerStatuses: [{ name: 'web', restartCount, state: { running: {} } }],
        }),
      );
      expect(odd, String(restartCount)).not.toHaveProperty('restarts');
    }
  });

  it('has no facts for a Pod that cannot say who it is: a name, a namespace and a uid, all text', () => {
    for (const lacking of ['name', 'namespace', 'uid'] as const) {
      expect(facts(changed('metadata', { [lacking]: undefined })), lacking).toBeUndefined();
      expect(facts(changed('metadata', { [lacking]: '' })), lacking).toBeUndefined();
    }
  });

  it('has the connection capabilities when they are known, `[]` when the cluster serves none of them, and none when they are not known', () => {
    expect(facts(whole, ['argo'])?.capabilities).toEqual(['argo']);
    expect(facts(whole, [])?.capabilities).toEqual([]);
    expect(facts(whole, undefined)).not.toHaveProperty('capabilities');
    const tooMany = Array.from({ length: 65 }, (_, index) => `g${index}`);
    expect(facts(whole, tooMany)).not.toHaveProperty('capabilities');
  });
});

describe('podSectionFacts', () => {
  it('is the five facts an Overview card can have, for a Pod that has a phase, and nothing for one that has none', () => {
    const published = facts(whole, ['argo']);
    expect(published && podSectionFacts(published)).toEqual({
      name: identity.name,
      namespace: 'shop',
      uid: 'uid-1',
      phase: 'Running',
      status: 'Running',
    });
    const declared = Object.keys(podOverview.protocol.fields).sort();
    expect(Object.keys(podSectionFacts(published ?? identity) ?? {}).sort()).toEqual(declared);
    const unphased = facts({ metadata: identity, spec: whole.spec });
    expect(unphased && podSectionFacts(unphased)).toBeUndefined();
  });
});

describe('podPlacement', () => {
  /** The Pod the way the page finds it: located in its route and connection, with the incarnation the native record has. */
  function located(object: unknown = whole, incarnation = 'uid-1') {
    const record = hostRecord(object);
    record.route.connection = 'west';
    record.record.reference.incarnation = incarnation;
    return locateObject(record, 'west', 'shop', identity.name, 'k8s:/pods', 'Pod');
  }

  it('places the three points for the Pod with its facts, and names its uid as the page\'s scope key', () => {
    const object = located();
    const placement = object && podPlacement(object, ['argo']);
    const expected = facts(whole, ['argo']);
    expect(placement?.view).toEqual({
      extensionScopeKey: 'uid-1',
      tabOutlet: { point: podTabs.id, context: expected },
      headerMenuOutlet: { point: podActions.id, context: expected },
    });
    expect(placement?.overview).toEqual([
      {
        point: podOverview.id,
        context: {
          name: identity.name,
          namespace: 'shop',
          uid: 'uid-1',
          phase: 'Running',
          status: 'Running',
        },
      },
    ]);
  });

  it('places the tab and the menu and no Overview card for a Pod with no phase', () => {
    const object = located({ ...whole, status: {} });
    const placement = object && podPlacement(object, undefined);
    expect(placement?.view.extensionScopeKey).toBe('uid-1');
    expect(placement?.overview).toEqual([]);
  });

  it('places nothing for a Pod whose own uid is not the incarnation it was located by', () => {
    expect(located(whole, 'replaced')).toBeUndefined();
    const object = located();
    const stale = object && { ...object, uid: 'replaced' };
    expect(stale && podPlacement(stale, undefined)).toBeUndefined();
  });
});
