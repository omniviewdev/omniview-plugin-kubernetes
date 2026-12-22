import {
  deploymentActions,
  deploymentTabs,
  serviceActions,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBindings } from '../certs/testing';
import { kindPages } from '../kinds';
import { configMapDefinition } from '../kinds/configmaps/definition';
import { deploymentDefinition } from '../kinds/deployments/definition';
import { useKindObject, type KindObjectView } from '../kinds/detail/useKindObject';
import { serviceDefinition } from '../kinds/services/definition';
import { hostRecord } from '../kinds/testing';

vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({
  ...(await load<typeof runtime>()),
  useConnections: () => ({ connections: { data: [{ id: 'west', name: 'West' }] } }),
  useConnectionMetadata: vi.fn(),
  useBinding: vi.fn(),
  extensionRootOf: vi.fn(),
}));
vi.mock('../kinds/detail/useKindObject', () => ({ useKindObject: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
beforeEach(() => {
  know();
  // The ConfigMap page names what its keys hold through `useBinding`; this file is about the menus, so that read is on its way.
  vi.mocked(runtime.useBinding).mockImplementation(fakeBindings().use as never);
});

const identity = { name: 'api', namespace: 'team' };
const managerLabel = 'extensions.omniview.dev/managed-by';
const SECRET = 'hunter2-never-published';
function recordFor(
  kind: 'Deployment' | 'Service',
  labels?: Record<string, string>,
  incarnation = 'uid-1',
  metadata: Record<string, unknown> = {},
) {
  const record = hostRecord(
    {
      apiVersion: kind === 'Deployment' ? 'apps/v1' : 'v1',
      kind,
      metadata: {
        ...identity,
        uid: incarnation,
        creationTimestamp: '2026-11-30T06:04:12Z',
        labels: labels ?? {},
        annotations: { 'example.com/other': SECRET },
        ...metadata,
      },
      spec: {
        replicas: 0,
        selector: { app: SECRET },
        template: { metadata: { labels: { [managerLabel]: 'template-only' } } },
      },
    },
    undefined,
    kind === 'Deployment' ? deploymentDefinition.type : serviceDefinition.type,
  );
  record.route.connection = 'west';
  record.record.reference.incarnation = incarnation;
  return record;
}
/** What the connection's metadata hook answers: nothing known yet, or the capabilities fact as the backend says it (comma-separated short names). */
function know(capabilities?: string) {
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
    supported: true,
    transportAvailable: capabilities !== undefined,
    isLoading: false,
    error: undefined,
    snapshot:
      capabilities === undefined
        ? undefined
        : {
            active: true,
            refreshing: false,
            entries: {
              'kubernetes.capabilities': { state: 'current', value: capabilities, observedAt: '' },
            },
          },
    refresh: vi.fn(),
  } as never);
}
function source(record: runtime.HostRecord, extra: Partial<KindObjectView> = {}) {
  vi.mocked(useKindObject).mockReturnValue({
    record,
    currentRecord: record,
    state: { kind: 'loaded' },
    failure: undefined,
    deleted: false,
    live: true,
    refreshing: false,
    connect: vi.fn(),
    retry: vi.fn(),
    refresh: vi.fn(),
    ...extra,
  });
}
function page(kind: 'Deployment' | 'Service', connection: string | undefined = 'west') {
  const pageId = kind === 'Deployment' ? 'deployment' : 'service';
  const registered = kindPages()[pageId];
  if (registered?.kind !== 'detail') throw new Error('missing ordinary detail page');
  const route: ContextV1['route'] = { page: pageId, connection, params: identity };
  const mounted = renderHook(
    (current: ContextV1['route']) => registered.usePage({ plugin: 'kubernetes', route: current }),
    { initialProps: route },
  );
  return { result: mounted.result, rerender: (current = route) => mounted.rerender(current) };
}

describe('published Kubernetes placements', () => {
  it('preserves an unconditional Deployment strip, never inherits a template label, and fences a replacement UID', () => {
    source(recordFor('Deployment'));
    const { result, rerender } = page('Deployment');
    expect(result.current.source.view?.tabOutlet).toEqual({
      point: deploymentTabs.id,
      context: { name: 'api', namespace: 'team', uid: 'uid-1', createdAt: '2026-11-30T06:04:12Z', replicas: 0, labelKeys: [] },
    });
    expect(result.current.source.view?.extensionScopeKey).toBe('uid-1');
    source(recordFor('Deployment', { [managerLabel]: 'manager', other: 'private' }, 'uid-2'));
    rerender();
    expect(result.current.source.view?.tabOutlet).toEqual({
      point: deploymentTabs.id,
      context: { name: 'api', namespace: 'team', uid: 'uid-2', createdAt: '2026-11-30T06:04:12Z', replicas: 0, labelKeys: [managerLabel, 'other'], managedBy: 'manager' },
    });
    expect(result.current.source.view?.extensionScopeKey).toBe('uid-2');
    expect(result.current.source.view?.tabs.overview).not.toHaveProperty('tabOutlet');
  });

  it('withholds all mounts on a failed, refreshing or retained preview, wrong route, connection, type or incarnation', () => {
    const record = recordFor('Deployment');
    source(record);
    const { result, rerender } = page('Deployment');
    const none = () => {
      expect(result.current.source.view).toBeDefined();
      expect(result.current.source.view).not.toHaveProperty('tabOutlet');
      expect(result.current.source.view).not.toHaveProperty('headerMenuOutlet');
      expect(result.current.source.view).not.toHaveProperty('extensionScopeKey');
    };
    for (const extra of [
      { refreshing: true },
      { failure: { kind: 'denied' } },
      { currentRecord: undefined },
    ] as const) {
      source(record, extra);
      rerender();
      none();
    }
    source(record);
    for (const route of [
      { page: 'other', params: identity, connection: 'west' },
      { page: 'deployment', params: identity, connection: undefined },
      { page: 'deployment', params: { ...identity, connection: 'other' }, connection: 'west' },
      { page: 'deployment', params: { ...identity, namespace: 'elsewhere' }, connection: 'west' },
      { page: 'deployment', params: { ...identity, name: 'another' }, connection: 'west' },
    ]) {
      rerender(route);
      none();
    }
    rerender({ page: 'deployment', params: identity, connection: 'unknown' });
    expect(result.current.source).toMatchObject({ state: { kind: 'not-found' }, view: undefined });
    for (const bad of [
      (r: runtime.HostRecord) => {
        r.record.reference.incarnation = 'replaced';
      },
      (r: runtime.HostRecord) => {
        delete r.record.reference.incarnation;
      },
      (r: runtime.HostRecord) => {
        r.record.reference.address.provider = 'foreign';
      },
      (r: runtime.HostRecord) => {
        r.record.reference.address.authority = '';
      },
      (r: runtime.HostRecord) => {
        r.record.reference.address.scope = [
          ...r.record.reference.address.scope,
          { dimension: 'namespace', value: 'elsewhere' },
        ];
      },
      (r: runtime.HostRecord) => {
        r.record.body = runtime.jsonToValue({
          kind: 'Service',
          metadata: { ...identity, uid: 'uid-1' },
        });
      },
      (r: runtime.HostRecord) => {
        r.record.body = runtime.jsonToValue({
          kind: 'Deployment',
          metadata: { ...identity, name: 'body-only', uid: 'uid-1' },
        });
      },
      (r: runtime.HostRecord) => {
        r.record.body = runtime.jsonToValue({
          kind: 'Deployment',
          metadata: { ...identity, namespace: 'elsewhere', uid: 'uid-1' },
        });
      },
      (r: runtime.HostRecord) => {
        r.record.reference.address.type = serviceDefinition.type;
      },
      (r: runtime.HostRecord) => {
        r.route.connection = 'east';
      },
    ]) {
      const changed = recordFor('Deployment');
      bad(changed);
      source(changed);
      rerender({ page: 'deployment', connection: 'west', params: identity });
      none();
    }
  });

  it('passes only the original Service record to the host witness and keeps a read-free tab eligible without it', () => {
    const record = recordFor('Service');
    source(record);
    const { result, rerender } = page('Service');
    expect(runtime.extensionRootOf).toHaveBeenCalledWith(record);
    expect(result.current.source.view?.tabOutlet).toEqual({ point: serviceTabs.id, context: { name: 'api', namespace: 'team', uid: 'uid-1', createdAt: '2026-11-30T06:04:12Z', labelKeys: [] } });
    expect(result.current.source.view).not.toHaveProperty('extensionRoot');
    const next = recordFor('Service', {}, 'uid-2');
    const witness = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((original) =>
      original === record ? witness : undefined,
    );
    rerender();
    expect(result.current.source.view?.extensionRoot).toBe(witness);
    vi.mocked(runtime.extensionRootOf).mockReturnValue(undefined);
    rerender();
    expect(result.current.source.view).not.toHaveProperty('extensionRoot');
    vi.mocked(runtime.extensionRootOf).mockImplementation((original) =>
      original === next ? witness : undefined,
    );
    source(next);
    rerender();
    expect(result.current.source.view?.extensionRoot).toBe(witness);
    expect(result.current.source.view?.extensionScopeKey).toBe('uid-2');
    expect(result.current.source.view?.tabOutlet?.context).toEqual({ name: 'api', namespace: 'team', uid: 'uid-2', createdAt: '2026-11-30T06:04:12Z', labelKeys: [] });
  });
});

describe('the menus of the Deployment and Service pages', () => {
  it('gives the Deployment\'s header menu the very facts of its tabs: who it is, when it was created, what its cluster serves, its replicas and its own labels, and nothing else of it', () => {
    know('argo,metrics');
    source(recordFor('Deployment', { [managerLabel]: 'manager', team: SECRET }));
    const view = page('Deployment').result.current.source.view;
    const facts = {
      name: 'api',
      namespace: 'team',
      uid: 'uid-1',
      createdAt: '2026-11-30T06:04:12Z',
      clusterCapabilities: ['argo', 'metrics'],
      replicas: 0,
      labelKeys: [managerLabel, 'team'],
      managedBy: 'manager',
    };
    expect(view?.headerMenuOutlet).toEqual({ point: deploymentActions.id, context: facts });
    expect(view?.tabOutlet).toEqual({ point: deploymentTabs.id, context: facts });
    // Not a label's value but the manager's, the selector, an annotation, nor anything else of the object.
    expect(JSON.stringify(view?.headerMenuOutlet)).not.toContain(SECRET);
  });

  it('gives the Service\'s header menu the very facts of its tabs, and only those that are known', () => {
    know('argo');
    source(recordFor('Service'));
    const known = page('Service').result.current.source.view;
    const facts = { name: 'api', namespace: 'team', uid: 'uid-1', createdAt: '2026-11-30T06:04:12Z', clusterCapabilities: ['argo'], labelKeys: [] };
    expect(known?.headerMenuOutlet).toEqual({ point: serviceActions.id, context: facts });
    expect(known?.tabOutlet).toEqual({ point: serviceTabs.id, context: facts });
    expect(JSON.stringify(known?.headerMenuOutlet)).not.toContain(SECRET);
    // A creation time that is no RFC 3339 time and a connection that has not said what it serves are not made up, in the tabs as in the menu.
    know();
    source(recordFor('Service', undefined, 'uid-1', { creationTimestamp: 'yesterday' }));
    const unknown = page('Service').result.current.source.view;
    const bare = { name: 'api', namespace: 'team', uid: 'uid-1', labelKeys: [] };
    expect(unknown?.headerMenuOutlet).toEqual({ point: serviceActions.id, context: bare });
    expect(unknown?.tabOutlet).toEqual({ point: serviceTabs.id, context: bare });
  });

  it('reads what the cluster serves only for an object that is on screen and read, and only for a kind that places a menu', () => {
    const read = vi.mocked(runtime.useConnectionMetadata);
    source(recordFor('Deployment'), { state: { kind: 'loading' } });
    page('Deployment');
    expect(read).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'west', enabled: false });
    source(recordFor('Deployment'));
    page('Deployment');
    expect(read).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'west', enabled: true });
    // A kind whose page places nothing of its own reads no fact of the connection, ready or not.
    const config = hostRecord(
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...identity, uid: 'uid-1' } },
      undefined,
      configMapDefinition.type,
    );
    config.route.connection = 'west';
    source(config);
    const registered = kindPages()[configMapDefinition.detail?.page ?? ''];
    if (registered?.kind !== 'detail') throw new Error('missing ordinary detail page');
    renderHook(() =>
      registered.usePage({ plugin: 'kubernetes', route: { page: 'configmap', connection: 'west', params: identity } }),
    );
    expect(read).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'west', enabled: false });
  });
});
