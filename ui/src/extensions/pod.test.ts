import { podActions, podOverview, podTabs } from '@omniviewdev/kubernetes-extension-points';
import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';
import { toPodDetail } from '../pod/data/object';

import { locateObject } from './object';
import { podFacts, podPlacement } from './pod';

// The facts the Pod points publish are the contract (`ui/extension-points/index.ts`), and this is what holds the builder to it: the facts of a whole Pod, each rule that leaves one out, and the three ways the same Pod is placed.

const identity = { name: 'api-7d9c6b5f4-x2x8q', namespace: 'shop', uid: 'uid-1' };
const SECRET = 'hunter2-never-published';

/** A Pod as a cluster serves it, with everything the facts read and several things they must never publish. */
const whole = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    ...identity,
    creationTimestamp: '2026-11-30T06:04:12Z',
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
      createdAt: '2026-11-30T06:04:12Z',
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
      clusterCapabilities: ['argo', 'metrics'],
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
    // The Overview card is declared with the very same facts and optional ones: a section may leave a fact out like a tab and a menu (a card that said fewer would be the five of K2a).
    expect(podOverview.protocol.fields).toEqual(podTabs.protocol.fields);
    expect(podOverview.protocol.optional).toEqual(podTabs.protocol.optional);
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
    // An empty value is no value, and a key that only looks like a recommended label is only a key. Keys are in UTF-16 code unit order, which is not a locale's (`N` before `i`).
    const odd = facts(
      changed('metadata', {
        labels: {
          'app.kubernetes.io/instance': '',
          'app.kubernetes.io/Name': 'x',
          'extensions.omniview.dev/managed-by': '',
        },
      }),
    );
    expect(odd).not.toHaveProperty('appInstance');
    expect(odd).not.toHaveProperty('appName');
    expect(odd).not.toHaveProperty('managedBy');
    expect(odd?.labelKeys).toEqual([
      'app.kubernetes.io/Name',
      'app.kubernetes.io/instance',
      'extensions.omniview.dev/managed-by',
    ]);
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

  it('has the status word of kubectl, not the phase', () => {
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
  });

  it('has a restart count only once EVERY regular container of the spec has said its own: none, or some, is not zero', () => {
    const restarts = (containerStatuses: unknown) =>
      facts(changed('status', { containerStatuses }));
    const said = (name: string, restartCount?: number) => ({ name, restartCount });
    // The whole spec has reported: the sum, a zero included, in whatever order the cluster lists the statuses.
    expect(restarts([said('web', 0), said('sidecar', 0)])?.restarts).toBe(0);
    expect(restarts([said('web', 2), said('sidecar', 1)])?.restarts).toBe(3);
    expect(restarts([said('sidecar', 1), said('web', 2)])?.restarts).toBe(3);
    // Nobody has reported (no list, an empty one) or only one of the two has: the Pod has not said it never restarted, so `restarts equals 0` must not match it.
    for (const statuses of [undefined, [], [said('web', 0)], [said('sidecar', 0)]]) {
      expect(restarts(statuses), JSON.stringify(statuses)).not.toHaveProperty('restarts');
    }
    // A status of a container the spec does not list covers none of its own: two statuses are not two containers.
    expect(restarts([said('web', 0), said('other', 0)])).not.toHaveProperty('restarts');
    // A count that is not a whole number of at least zero is not a count, and the others' do not make it good.
    for (const restartCount of [-1, 1.5, 2 ** 53, undefined]) {
      const odd = restarts([said('web', restartCount), said('sidecar', 5)]);
      expect(odd, String(restartCount)).not.toHaveProperty('restarts');
    }
    // A Pod that lists no regular container has no count to sum.
    expect(facts(changed('spec', { containers: [] }))).not.toHaveProperty('restarts');
  });

  it('never counts the restarts of an init container, a sidecar or an ephemeral container, and a status under another list covers no regular container', () => {
    const counted = facts({
      ...whole,
      spec: {
        ...whole.spec,
        initContainers: [{ name: 'migrate' }, { name: 'proxy', restartPolicy: 'Always' }],
      },
      status: {
        ...whole.status,
        initContainerStatuses: [
          { name: 'migrate', restartCount: 4 },
          { name: 'proxy', restartCount: 9 },
        ],
        ephemeralContainerStatuses: [{ name: 'debugger', restartCount: 6 }],
      },
    });
    expect(counted?.restarts).toBe(3);
    // A regular container whose status is not under `containerStatuses` has not reported there.
    const elsewhere = facts({
      ...whole,
      status: {
        ...whole.status,
        containerStatuses: [{ name: 'web', restartCount: 0 }],
        initContainerStatuses: [{ name: 'sidecar', restartCount: 0 }],
      },
    });
    expect(elsewhere).not.toHaveProperty('restarts');
  });

  it('publishes the default container only when the annotation is a container name the Pod has: a DNS label of at most 63 characters that is one of its regular containers', () => {
    const annotated = (value: string, containers: readonly string[] = ['web', 'sidecar']) =>
      facts({
        ...whole,
        metadata: {
          ...whole.metadata,
          annotations: { 'kubectl.kubernetes.io/default-container': value },
        },
        spec: { ...whole.spec, containers: containers.map((name) => ({ name })) },
      });
    expect(annotated('web')?.defaultContainer).toBe('web');
    expect(annotated('sidecar')?.defaultContainer).toBe('sidecar');
    // Not one of the Pod's regular containers (another name, an init container's, a name that only looks like one).
    for (const odd of ['other', 'migrate', 'WEB', 'we b', 'web\n', ' web', 'web ', '-web', 'web-', 'we_b', '']) {
      expect(annotated(odd), JSON.stringify(odd)).not.toHaveProperty('defaultContainer');
    }
    // Text that is no name is never published, whatever its length: the 4,096 units the host takes of a string are no licence to publish a manifest or a secret, not even one a container is "named" after.
    for (const text of ['hunter2 never published', `{"data":"${SECRET}"}`, 'x'.repeat(64), 'x'.repeat(4096), 'x'.repeat(4097)]) {
      expect(annotated(text, [text, 'web']), text.slice(0, 12)).not.toHaveProperty('defaultContainer');
    }
    // 63 characters is the longest a name can be, and a container may have it.
    expect(annotated('x'.repeat(63), ['x'.repeat(63)])?.defaultContainer).toBe('x'.repeat(63));
    // A Pod with no such annotation says nothing of one.
    expect(facts(changed('metadata', { annotations: undefined }))).not.toHaveProperty('defaultContainer');
  });

  it('has the time the Pod was created, as the API server says it, and none that is not an RFC 3339 time', () => {
    expect(facts(whole)?.createdAt).toBe('2026-11-30T06:04:12Z');
    for (const stamp of ['2026-11-30T06:04:12.123456Z', '2026-11-30T06:04:12+02:00', '2026-11-30T06:04:12-05:30']) {
      expect(facts(changed('metadata', { creationTimestamp: stamp }))?.createdAt, stamp).toBe(stamp);
    }
    for (const stamp of [undefined, '', 'yesterday', '2026-11-30', '2026-11-30 06:04:12', '2026-11-30T06:04:12', '2026-13-30T06:04:12Z', '2026-11-30T06:04:12Z ', 'x'.repeat(4097)]) {
      expect(facts(changed('metadata', { creationTimestamp: stamp })), String(stamp)).not.toHaveProperty('createdAt');
    }
  });

  it('publishes a text whole or not at all: 4,096 units are published and 4,097 are not, and a Pod whose own name is past the bound has no facts', () => {
    const units = (length: number) => 'x'.repeat(length);
    expect(facts(changed('spec', { serviceAccountName: units(4096) }))?.serviceAccount).toHaveLength(4096);
    expect(facts(changed('spec', { serviceAccountName: units(4097) }))).not.toHaveProperty('serviceAccount');
    expect(facts(changed('spec', { nodeName: units(4097) }))).not.toHaveProperty('node');
    expect(facts(changed('metadata', { labels: { 'app.kubernetes.io/name': units(4097) } }))).not.toHaveProperty('appName');
    expect(facts(changed('metadata', { name: units(4096) }))?.name).toHaveLength(4096);
    expect(facts(changed('metadata', { name: units(4097) }))).toBeUndefined();
  });

  it('has no facts for a Pod that cannot say who it is: a name, a namespace and a uid, all text', () => {
    for (const lacking of ['name', 'namespace', 'uid'] as const) {
      expect(facts(changed('metadata', { [lacking]: undefined })), lacking).toBeUndefined();
      expect(facts(changed('metadata', { [lacking]: '' })), lacking).toBeUndefined();
    }
  });

  it('has the cluster capabilities when they are known, `[]` when the cluster serves none of them, and none when they are not known', () => {
    expect(facts(whole, ['argo'])?.clusterCapabilities).toEqual(['argo']);
    expect(facts(whole, [])?.clusterCapabilities).toEqual([]);
    expect(facts(whole, undefined)).not.toHaveProperty('clusterCapabilities');
    const tooMany = Array.from({ length: 65 }, (_, index) => `g${index}`);
    expect(facts(whole, tooMany)).not.toHaveProperty('clusterCapabilities');
    // The fact is the cluster's: no fact of a Pod is called `capabilities`, which a Pod's `securityContext` has.
    expect(facts(whole, ['argo'])).not.toHaveProperty('capabilities');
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
    expect(placement?.overview).toEqual([{ point: podOverview.id, context: expected }]);
  });

  it('places the Overview card for a Pod that has no phase, node or address too, with the facts of its tab and none made up for what it has not', () => {
    const object = located({ ...whole, spec: { containers: [{ name: 'web' }] }, status: {} });
    const placement = object && podPlacement(object, undefined);
    const card = placement?.overview[0]?.context;
    expect(placement?.view.extensionScopeKey).toBe('uid-1');
    expect(card).toEqual(placement?.view.tabOutlet?.context);
    expect(card).toMatchObject({ name: identity.name, uid: 'uid-1', containers: ['web'], appInstance: 'guestbook' });
    for (const unknown of ['phase', 'node', 'podIP', 'restarts', 'clusterCapabilities']) {
      expect(card, unknown).not.toHaveProperty(unknown);
    }
  });

  it('places nothing for a Pod whose own uid is not the incarnation it was located by', () => {
    expect(located(whole, 'replaced')).toBeUndefined();
    const object = located();
    const stale = object && { ...object, uid: 'replaced' };
    expect(stale && podPlacement(stale, undefined)).toBeUndefined();
  });
});
