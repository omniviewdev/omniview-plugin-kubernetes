import {
  deploymentTabs,
  podActions,
  podTabs,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CAPABILITIES_KEY, useRowCapabilities } from '../extensions/capabilities';
import { podFacts } from '../extensions/pod';
import { toPodDetail } from '../pod/data/object';

import { configMapDefinition } from './configmaps/definition';
import { deploymentDefinition } from './deployments/definition';
import { listDefinition } from './list';
import { podDefinition } from './pods/definition';
import { serviceDefinition } from './services/definition';
import { hostRecord } from './testing';

import { kindPages } from './index';

// What the lists add to a ROW's context menu and to the page a row's menu opens: the menu of a Pod row (`rowOutlet`, the `pod-actions` point with that Pod's facts) and, for every kind whose page places tabs, where
// the row's own page is and the key it names its object by (`rowDetail`, with the page's `tabPoints`). The host asks for both when a row's menu opens, with the row in memory and nothing else.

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
  const { rowOutlet } = listDefinition(podDefinition);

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

  it('adds the capabilities a page of the row\'s own connection has said, and never another connection\'s', () => {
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
    expect(rowOutlet?.(west)?.context).toMatchObject({ capabilities: ['argo', 'metrics'] });
    expect(rowOutlet?.(east)?.context).not.toHaveProperty('capabilities');
    page.unmount();
    expect(rowOutlet?.(west)?.context).not.toHaveProperty('capabilities');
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
      const { rowDetail } = listDefinition(kind);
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
      const { rowDetail } = listDefinition(kind);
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
    expect(listDefinition(configMapDefinition).rowDetail).toBeUndefined();
  });

  it('adds a menu to the rows of the Pods list alone: the Deployment and the Service have no menu point on a row yet', () => {
    expect(listDefinition(podDefinition).rowOutlet).toBeDefined();
    expect(listDefinition(deploymentDefinition).rowOutlet).toBeUndefined();
    expect(listDefinition(serviceDefinition).rowOutlet).toBeUndefined();
  });
});
