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

// What other plugins add to a page is at the host's points, which the host places from the record the page gives: the plugin places no point of its own on an object. Mounted as the registry mounts them.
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

describe('what a page gives the host for what other plugins add', () => {
  it.each([
    ['Ingress', ingressDefinition, 'shop'],
    ['ServiceAccount', serviceAccountDefinition, 'shop'],
    ['Node', nodeDefinition, undefined],
    ['PersistentVolume', persistentVolumeDefinition, undefined],
    ['Service', serviceDefinition, 'shop'],
  ] as const)('the %s page gives its record and places no point of its own', (kind, definition, namespace) => {
    const name = 'web';
    const metadata = { name, uid: 'uid-1', ...(namespace === undefined ? {} : { namespace }) };
    const record = hostRecord({ apiVersion: 'v1', kind, metadata }, undefined, definition.type);
    record.route.connection = CONNECTION;
    record.record.reference.incarnation = 'uid-1';
    if (namespace === undefined) record.record.reference.address.scope = [];
    const displayedRecord = () => record;
    vi.mocked(read.useKindObject).mockReturnValue({
      state: { kind: 'loaded' }, failure: undefined, record, currentRecord: record, deleted: false, unfollowed: false, live: true, refreshing: false,
      connect: vi.fn(), retry: vi.fn(), refresh: vi.fn(), deleteTarget: () => undefined, deleteGeneration: undefined,
      readableRecord: undefined, readableTarget: undefined, displayedRecord,
    } as never);
    const context = {
      plugin: 'kubernetes',
      route: { connection: CONNECTION, page: definition.detail?.page, params: { name, ...(namespace === undefined ? {} : { namespace }) } },
    } as unknown as ContextV1;

    const { result } = renderHook(() => useKindDetailPage(definition as unknown as DetailedKind, context, () => undefined));

    const view = result.current.source.view;
    expect(view).toBeDefined();
    expect(result.current.record).toBe(displayedRecord);
    for (const member of ['tabOutlet', 'headerMenuOutlet']) expect(view, member).not.toHaveProperty(member);
    expect(view?.tabs.overview).not.toHaveProperty('outlets');
    expect(definition.detail).not.toHaveProperty('tabPoints');
  });
});
