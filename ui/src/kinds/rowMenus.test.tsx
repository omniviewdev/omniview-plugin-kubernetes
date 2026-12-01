import {
  deploymentActions,
  deploymentTabs,
  podActions,
  podTabs,
  serviceActions,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CAPABILITIES_KEY, useRowCapabilities } from '../extensions/capabilities';
import { podFacts } from '../extensions/pod';
import { podPageDefinition } from '../pod';
import { toPodDetail } from '../pod/data/object';

import { configMapDefinition } from './configmaps/definition';
import { rowLabel, rowTarget } from './definition';
import { deploymentDefinition } from './deployments/definition';
import { listDefinition } from './list';
import { podDefinition } from './pods/definition';
import { serviceDefinition } from './services/definition';
import { hostRecord } from './testing';

import { KINDS, detailTarget, kindPages } from './index';

// What the lists add to a ROW's context menu and to the page a row's menu opens: the menu of a Pod, Deployment or Service row (`rowOutlet`, the kind's own point with that object's facts), what the row is called to the person a command chosen
// in it asks (`rowLabel`) and, for every kind whose page places tabs, where the row's own page is and the key it names its object by (`rowDetail`, with the page's `tabPoints`). The host asks for them when a row's menu opens, with the row in memory and nothing else.

vi.mock('@omniviewdev/runtime/ui/v1', async (load) => ({
  ...(await load<typeof runtime>()),
  useConnectionMetadata: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const pod = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    name: 'api-7d9c6b5f4-x2x8q',
    namespace: 'shop',
    uid: 'uid-pod',
    labels: { 'app.kubernetes.io/instance': 'guestbook' },
  },
  spec: { nodeName: 'node-a', containers: [{ name: 'web' }] },
  status: { phase: 'Running', podIP: '10.0.0.7' },
};

/** A record the way the list holds it: in a connection, with the incarnation the native record gives its object. */
function record(object: unknown, type: string, connection = 'west', incarnation: string | null = 'uid') {
  const made = hostRecord(object, undefined, type);
  made.route.connection = connection;
  if (incarnation !== null) {
    made.record.reference.incarnation = incarnation;
  }

  return made;
}
const podOf = (connection = 'west', incarnation: string | null = 'uid-pod') =>
  record(pod, podDefinition.type, connection, incarnation);

describe('the row menu of the Pods list', () => {
  const { rowOutlet } = listDefinition(podDefinition, detailTarget);

  it('is the Pod\'s point with the facts of the Pod the row holds: the row\'s own, and nothing the row does not say', () => {
    const row = podDefinition.model.row(podOf());
    const expected = podFacts(toPodDetail(pod), undefined);
    expect(expected).toBeDefined();
    expect(rowOutlet?.(row)).toEqual({ point: podActions.id, context: expected });
    // Another Pod's row says another Pod: the same list, two rows, two sets of facts.
    const other = podDefinition.model.row(
      record({ ...pod, metadata: { ...pod.metadata, name: 'web-2', uid: 'uid-2' } }, podDefinition.type, 'west', 'uid-2'),
    );
    expect(rowOutlet?.(other)?.context).toMatchObject({ name: 'web-2', uid: 'uid-2' });
  });

  it('adds the cluster capabilities a page of the row\'s own connection has said, and never another connection\'s', () => {
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      snapshot: {
        active: true,
        refreshing: false,
        entries: { [CAPABILITIES_KEY]: { state: 'current', value: 'argo,metrics', observedAt: '' } },
      },
      refresh: vi.fn(),
    } as never);
    const page = renderHook(() => useRowCapabilities({ plugin: 'kubernetes', connection: 'west', ready: true }));
    const west = podDefinition.model.row(podOf('west'));
    const east = podDefinition.model.row(podOf('east'));
    const opened = rowOutlet?.(west)?.context;
    expect(opened).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
    expect(rowOutlet?.(east)?.context).not.toHaveProperty('clusterCapabilities');
    page.unmount();
    // A menu made while the page had them keeps them (it is a snapshot of the moment it opened); the next one made has none, and one made after they arrive has them.
    expect(opened).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
    expect(rowOutlet?.(west)?.context).not.toHaveProperty('clusterCapabilities');
  });

  it('has no menu to add for a row that is not what its record says: made by hand, replaced, or of a record that names another object', () => {
    const made = podDefinition.model.row(podOf());
    expect(rowOutlet?.({ ...made })).toBeUndefined();
    expect(rowOutlet?.(podDefinition.model.row(podOf('west', null)))).toBeUndefined();
    expect(rowOutlet?.(podDefinition.model.row(podOf('west', 'replaced')))).toBeUndefined();
    const misnamed = podOf();
    misnamed.record.reference.address.id = 'another';
    expect(rowOutlet?.(podDefinition.model.row(misnamed))).toBeUndefined();
  });
});

describe('the row menus of the Deployments and Services lists', () => {
  const created = '2026-11-30T06:04:12Z';
  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'api',
      namespace: 'shop',
      uid: 'uid-d',
      creationTimestamp: created,
      labels: { 'extensions.omniview.dev/managed-by': 'argo', team: 'private' },
      annotations: { note: 'private' },
    },
    spec: { replicas: 3, selector: { matchLabels: { app: 'private' } } },
    status: { observedGeneration: 4, readyReplicas: 2 },
  };
  const service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: 'api', namespace: 'shop', uid: 'uid-s', creationTimestamp: created },
    spec: { type: 'LoadBalancer', selector: { app: 'private' }, clusterIP: '10.0.0.1', externalIPs: ['203.0.113.9'], ports: [{ port: 8443 }] },
  };
  const rowOf = (kind: typeof deploymentDefinition | typeof serviceDefinition, object: typeof service, connection = 'west', incarnation = object.metadata.uid) =>
    kind.model.row(record(object, kind.type, connection, incarnation));

  it('are the kind\'s point with the facts of the row\'s own object: who it is, its creation time and what its cluster serves, its own replicas or type and labels, and nothing else of it', () => {
    // What the cluster serves is said by a page of the row's connection (the wiring of each list's page to this hook is held by `useKindPage.test.tsx`).
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      snapshot: {
        active: true,
        refreshing: false,
        entries: { [CAPABILITIES_KEY]: { state: 'current', value: 'argo,metrics', observedAt: '' } },
      },
      refresh: vi.fn(),
    } as never);
    renderHook(() => useRowCapabilities({ plugin: 'kubernetes', connection: 'west', ready: true }));

    const facts = { createdAt: created, clusterCapabilities: ['argo', 'metrics'] };
    const opened = [
      listDefinition(deploymentDefinition, detailTarget).rowOutlet?.(rowOf(deploymentDefinition, deployment as never)),
      listDefinition(serviceDefinition, detailTarget).rowOutlet?.(rowOf(serviceDefinition, service)),
    ];
    expect(opened).toEqual([
      {
        point: deploymentActions.id,
        context: {
          name: 'api',
          namespace: 'shop',
          uid: 'uid-d',
          replicas: 3,
          readyReplicas: 2,
          managedBy: 'argo',
          labelKeys: ['extensions.omniview.dev/managed-by', 'team'],
          ...facts,
        },
      },
      { point: serviceActions.id, context: { name: 'api', namespace: 'shop', uid: 'uid-s', type: 'LoadBalancer', clusterIP: '10.0.0.1', labelKeys: [], ...facts } },
    ]);
    // A label value but the manager's, an annotation, the selector, an external address and a port are not facts.
    for (const word of ['private', '203.0.113.9', '8443']) {
      expect(JSON.stringify(opened), word).not.toContain(word);
    }
  });

  it('have no menu to add for a row that is not what its record says: made by hand, or replaced', () => {
    for (const [kind, object] of [[deploymentDefinition, deployment], [serviceDefinition, service]] as const) {
      const { rowOutlet } = listDefinition(kind, detailTarget);
      const made = rowOf(kind, object as never);
      expect(rowOutlet?.(made), kind.kind).toBeDefined();
      expect(rowOutlet?.({ ...made }), kind.kind).toBeUndefined();
      expect(rowOutlet?.(rowOf(kind, object as never, 'west', 'replaced')), kind.kind).toBeUndefined();
    }
  });
});

describe('what a command chosen in a menu is said to be for', () => {
  const named = (kind: typeof podDefinition | typeof deploymentDefinition | typeof serviceDefinition) =>
    kind.model.row(record({ apiVersion: 'v1', kind: kind.kind, metadata: { name: 'one', namespace: 'shop', uid: 'uid-x' } }, kind.type, 'west', 'uid-x'));

  it('is the object qualified by its namespace, on every list that has a row menu and on none that has not, and never the row\'s key or the object\'s uid', () => {
    expect(KINDS.filter((kind) => listDefinition(kind, detailTarget).rowOutlet !== undefined).map((kind) => kind.kind)).toEqual(['Pod', 'Deployment', 'Service']);
    for (const kind of KINDS) {
      const { rowOutlet, rowLabel: label } = listDefinition(kind, detailTarget);
      expect(label !== undefined, kind.kind).toBe(rowOutlet !== undefined);
    }

    for (const kind of [podDefinition, deploymentDefinition, serviceDefinition]) {
      const row = named(kind);
      const label = listDefinition(kind, detailTarget).rowLabel?.(row);
      expect(label, kind.kind).toBe('shop/one');
      expect(row.key, kind.kind).not.toBe('');
      expect(label, kind.kind).not.toContain(row.key);
      expect(label, kind.kind).not.toContain('uid-x');
    }
  });

  it('is the bare name of an object that lives in no namespace, nothing for a row that names no object, and never longer than the host takes of a name', () => {
    expect(rowLabel({ name: 'node-a', namespace: '' })).toBe('node-a');
    expect(rowLabel({ name: '', namespace: 'shop' })).toBeUndefined();
    const long = rowLabel({ name: 'n'.repeat(253), namespace: 'x'.repeat(63) });
    expect(long).toHaveLength(256);
    expect(long?.startsWith(`${'x'.repeat(63)}/n`)).toBe(true);
    expect(rowLabel({ name: 'n'.repeat(192), namespace: 'x'.repeat(63) })).toHaveLength(256);
  });

  it('is the object\'s own name in the heading of a page of one object, which the host takes from the route\'s parameter the page names its object by', () => {
    // The host's heading is the route parameter named by the definition's `identity.name` (`headingOf`), and the link of a row's name, which is the route that opens the page, carries the object's name under it.
    const pages = kindPages();
    for (const kind of KINDS.filter((candidate) => candidate.detail !== undefined)) {
      const found = kind === podDefinition ? { definition: podPageDefinition } : pages[kind.detail?.page ?? ''];
      const definition = found && 'definition' in found ? found.definition : undefined;
      expect(definition?.identity.name, kind.kind).toBe('name');
      const row = { key: 'row-key', name: 'one', namespace: kind.namespaced ? 'shop' : '', nameTail: 0, createdAt: undefined };
      expect(rowTarget(kind.detail, row)?.params[definition?.identity.name ?? ''], kind.kind).toBe('one');
    }
  });
});

describe('where a row\'s own page is, for a menu that opens one of its tabs', () => {
  const rowOf = (kind: typeof podDefinition | typeof deploymentDefinition | typeof serviceDefinition) =>
    (object: unknown, connection = 'west', incarnation: string | null = 'uid-x') =>
      kind.model.row(record(object, kind.type, connection, incarnation));
  const object = (kind: string, name: string) => ({
    apiVersion: 'v1',
    kind,
    metadata: { name, namespace: 'shop', uid: 'uid-x' },
  });

  it('names the page by the link the row\'s name makes and the key by the object\'s uid, for the Pod, the Deployment and the Service', () => {
    const cases = [
      [podDefinition, 'Pod', 'pod'],
      [deploymentDefinition, 'Deployment', 'deployment'],
      [serviceDefinition, 'Service', 'service'],
    ] as const;
    for (const [kind, noun, page] of cases) {
      const { rowDetail } = listDefinition(kind, detailTarget);
      const row = rowOf(kind)(object(noun, 'one'));
      expect(rowDetail?.(row), noun).toEqual({
        page,
        params: { namespace: 'shop', name: 'one' },
        key: 'uid-x',
      });
    }
  });

  it('has no target for a row whose record names no incarnation or one that no page could name its object by', () => {
    for (const kind of [podDefinition, deploymentDefinition, serviceDefinition]) {
      const { rowDetail } = listDefinition(kind, detailTarget);
      const row = rowOf(kind);
      expect(rowDetail?.(row(object('X', 'one'), 'west', null)), kind.kind).toBeUndefined();
      expect(rowDetail?.(row(object('X', 'one'), 'west', '')), kind.kind).toBeUndefined();
      expect(rowDetail?.(row(object('X', 'one'), 'west', 'u'.repeat(256))), kind.kind).toBeDefined();
      expect(rowDetail?.(row(object('X', 'one'), 'west', 'u'.repeat(257))), kind.kind).toBeUndefined();
      expect(rowDetail?.({ ...row(object('X', 'one')) }), kind.kind).toBeUndefined();
    }
  });

  it('says the tab points of the page, ahead of its data: the Pod\'s, the Deployment\'s and the Service\'s, and no list says a target for a kind whose page places none', () => {
    const pages = kindPages();
    const tabPoints = (id: string) => {
      const found = pages[id];
      return found?.kind === 'detail' ? found.definition.tabPoints : 'not a detail page';
    };
    expect(tabPoints('deployment')).toEqual([deploymentTabs.id]);
    expect(tabPoints('service')).toEqual([serviceTabs.id]);
    expect(podDefinition.detail.tabPoints).toEqual([podTabs.id]);
    expect(configMapDefinition.detail?.tabPoints).toBeUndefined();
    expect(tabPoints('configmap')).toBeUndefined();
    expect(listDefinition(configMapDefinition, detailTarget).rowDetail).toBeUndefined();
  });
});
