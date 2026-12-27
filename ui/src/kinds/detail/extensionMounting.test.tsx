import {
  ingressOverview,
  ingressTabs,
  nodeOverview,
  nodeTabs,
  persistentVolumeOverview,
  persistentVolumeTabs,
  serviceAccountOverview,
  serviceAccountTabs,
  serviceOverview,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ingressDefinition } from '../ingresses/definition';
import { nodeDefinition } from '../nodes/definition';
import { persistentVolumeDefinition } from '../persistentvolumes/definition';
import { serviceAccountDefinition } from '../serviceaccounts/definition';
import { serviceDefinition } from '../services/definition';
import { hostRecord } from '../testing';

import { useKindDetailPage, type DetailedKind } from './useKindDetailPage';
import * as read from './useKindObject';

// The pages that place the tabs and the cards of the points that only say which object they are about: mounted as the registry mounts them.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { useFakeBinding } = await import('../../history/fakeBinding');
  return { ...actual, useConnections: vi.fn(), useConnectionMetadata: vi.fn(), useBinding: useFakeBinding, useResourceTypes: () => ({ resourceTypes: { data: [] } }) };
});
vi.mock('./useKindObject', () => ({ useKindObject: vi.fn() }));

const CONNECTION = 'kind-a-54c660ecd1';

beforeEach(() => {
  vi.mocked(runtime.useConnections).mockReturnValue({
    connections: { data: [{ id: CONNECTION, name: 'kind-a', labels: {}, data: { context: 'kind-a' } }], isPending: false },
  } as never);
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: true, transportAvailable: false, isLoading: false, error: undefined, snapshot: undefined } as never);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('the pages that place a point for contributors', () => {
  it.each([
    ['Ingress', ingressDefinition, ingressTabs, ingressOverview, 'shop', [ingressTabs.id]],
    ['ServiceAccount', serviceAccountDefinition, serviceAccountTabs, serviceAccountOverview, 'shop', [serviceAccountTabs.id]],
    ['Node', nodeDefinition, nodeTabs, nodeOverview, undefined, [nodeTabs.id]],
    ['PersistentVolume', persistentVolumeDefinition, persistentVolumeTabs, persistentVolumeOverview, undefined, [persistentVolumeTabs.id]],
    ['Service', serviceDefinition, serviceTabs, serviceOverview, 'shop', [serviceTabs.id]],
  ] as const)('a %s page places its tabs and its card on the object, and says the tabs ahead of its data', (kind, definition, tabs, card, namespace, stated) => {
    const name = 'web';
    const metadata = { name, uid: 'uid-1', ...(namespace === undefined ? {} : { namespace }) };
    const record = hostRecord({ apiVersion: 'v1', kind, metadata }, undefined, definition.type);
    record.route.connection = CONNECTION;
    record.record.reference.incarnation = 'uid-1';
    if (namespace === undefined) record.record.reference.address.scope = [];
    vi.mocked(read.useKindObject).mockReturnValue({
      state: { kind: 'loaded' }, failure: undefined, record, currentRecord: record, deleted: false, unfollowed: false, live: true, refreshing: false,
      connect: vi.fn(), retry: vi.fn(), refresh: vi.fn(), deleteTarget: () => undefined, deleteGeneration: undefined,
      readableRecord: undefined, readableTarget: undefined,
    } as never);
    const context = {
      plugin: 'kubernetes',
      route: { connection: CONNECTION, page: definition.detail?.page, params: { name, ...(namespace === undefined ? {} : { namespace }) } },
    } as unknown as ContextV1;

    const { result } = renderHook(() => useKindDetailPage(definition as unknown as DetailedKind, context, () => undefined));

    const view = result.current.source.view;
    expect(view?.extensionScopeKey).toBe('uid-1');
    expect(view?.tabOutlet?.point).toBe(tabs.id);
    const overview = view?.tabs.overview;
    expect(overview?.kind === 'overview' ? overview.outlets?.map((one) => one.point) : undefined).toEqual([card.id]);
    expect(definition.detail?.tabPoints).toEqual(stated);
  });
});
