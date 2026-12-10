import * as kit from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { ContextV1 } from '../contract/v1';
import { hostRecord } from '../kinds/testing';

import { DISCOVERED_RESOURCE } from './catalog';
import { discoveryResourcePage } from './detail';

vi.mock('@omniviewdev/runtime/ui/v1', async (original) => ({
  ...await original<typeof runtime>(),
  useConnections: vi.fn(),
  useConnectionReadiness: vi.fn(),
  useResourceTypes: vi.fn(),
  useResolvedResourceTarget: vi.fn(),
  useResources: vi.fn(),
  resolveResourceSchema: vi.fn(),
}));

// Monaco is the rendering boundary; exercise the real manifest and authorization logic.
vi.mock('@omniviewdev/kit', async (original) => ({
  ...await original<typeof kit>(),
  CodeEditor: ({ accessibleLabel, value, readOnly, onChange }: kit.CodeEditorProps) => <textarea aria-label={accessibleLabel} value={value} readOnly={readOnly} onChange={(event) => onChange?.(event.currentTarget.value)} />,
  EditorWorkspace: ({ children }: kit.EditorWorkspaceProps) => children,
}));

const connection = 'kind-test';
const version = 'discovery.fixture/v1';
const representation = `kubernetes.object.v1/${version}`;
const modelRepresentation = `kubernetes.model.v1/${version}`;
const name = 'shared';
const nameDimension = { name: 'name', allowEmpty: false };
const namespaceDimension = { name: 'namespace', allowEmpty: false };
const namespaced = { type: 'k8s:discovery.fixture/widgets', displayName: 'Widget', identityDimensions: [namespaceDimension], queryDimensions: [namespaceDimension, nameDimension] };
const cluster = { type: 'k8s:discovery.fixture/clusterwidgets', displayName: 'ClusterWidget', identityDimensions: [], queryDimensions: [nameDimension] };
const refetch = async () => undefined;

function fixture(type: typeof namespaced, namespace: string | undefined, marker: string): runtime.HostRecord {
  const host = hostRecord({ apiVersion: version, kind: type.displayName, metadata: { name, ...(namespace === undefined ? {} : { namespace }), uid: marker, resourceVersion: '7' }, spec: { marker } }, marker, type.type);
  const { reference } = host.record;
  return { ...host, record: { ...host.record, reference: { ...reference, incarnation: marker, address: { ...reference.address, scope: namespace === undefined ? [] : reference.address.scope } }, sourceRevision: '7' } };
}

function publish(records: readonly runtime.HostRecord[], mode: 'readable' | 'retained' | 'denied' = 'readable') {
  const data = { records, view: { viewGeneration: '1', ...(mode === 'readable' ? { readableGeneration: '1' } : {}) } };
  vi.mocked(runtime.useResources).mockImplementation(({ request }) => ({
    resources: { data: request === undefined ? undefined : data, isSuccess: request !== undefined, refetch },
    acquired: request === undefined ? undefined : { page: data },
    source: mode === 'denied' ? { state: 'failed', error: { code: 'FORBIDDEN', title: 'Denied', message: 'Resource read denied' } } : undefined,
    isLive: mode === 'readable',
    isSynced: mode !== 'denied',
    isAcquiredRequestCurrent: request !== undefined,
  } as never));
}

function Page({ type, namespace }: { type: string; namespace?: string }) {
  const context: ContextV1 = { plugin: 'kubernetes', route: { page: DISCOVERED_RESOURCE, connection, params: { type, name, ...(namespace === undefined ? {} : { namespace }) } } };
  const { source } = discoveryResourcePage.usePage(context);
  const tab = source.view?.tabs.editor;
  return <><button type="button" onClick={() => { void source.refresh?.(); }}>Refresh resource</button>{source.state.kind === 'failed' || source.state.kind === 'not-found' || source.state.kind === 'denied' ? source.state.message : null}{tab?.kind === 'custom' ? tab.content : null}</>;
}

function catalog(error?: { code: string; title: string; message: string }) {
  vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: {
    data: [namespaced, cluster].map((type) => ({ ...type, defaultRepresentation: representation, modelRepresentation, capabilities: [{ operation: 'enumerate', scope: [] }, { operation: 'sourceUpdates', scope: [] }] })),
    error,
    refetch,
  } } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: connection, name: 'Fixture' }], isPending: false } } as never);
  vi.mocked(runtime.useConnectionReadiness).mockReturnValue({ phase: 'connected', connect: refetch, retry: refetch });
  catalog();
  vi.mocked(runtime.useResolvedResourceTarget).mockImplementation(({ enabled, route, scope, type }) => ({
    data: enabled ? { targetId: 'target-1', target: { route, scope, type, provider: 'kubernetes', authority: 'local:test', representation } } : undefined,
    refetch,
  } as never));
  vi.mocked(runtime.resolveResourceSchema).mockRejectedValue(new Error('OpenAPI is unavailable'));
});

it('opens a namespaced CRD instance even without OpenAPI and hides it after the read is denied', async () => {
  const widget = fixture(namespaced, 'team', 'allowed-manifest');
  const other = fixture(namespaced, 'other', 'wrong-namespace');
  publish([other, widget]);
  const page = render(<Page type={namespaced.type} namespace="team" />);
  const yaml = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Widget YAML · shared' });
  expect(yaml.value).toContain('allowed-manifest');
  expect(yaml).not.toHaveAttribute('readonly');
  expect(yaml.value).not.toContain('wrong-namespace');
  expect(runtime.useResolvedResourceTarget).toHaveBeenCalledWith(expect.objectContaining({ type: namespaced.type, scope: [
    { dimension: 'namespace', match: 'oneOf', values: ['team'] },
    { dimension: 'name', match: 'oneOf', values: [name] },
  ] }));

  publish([widget], 'denied');
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect(screen.getByText(/do not have permission to read Widget shared in namespace team/)).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('re-resolves a rebound exact target instead of retrying its obsolete authority', async () => {
  let authority = 'local:test';
  const resolveAgain = vi.fn(async () => undefined);
  vi.mocked(runtime.useResolvedResourceTarget).mockImplementation(({ enabled, route, scope, type }) => ({
    data: enabled ? { targetId: 'target-1', target: { route, scope, type, provider: 'kubernetes', authority, representation } } : undefined,
    refetch: resolveAgain,
  } as never));
  publish([fixture(namespaced, 'team', 'before-rebind')]);
  const page = render(<Page type={namespaced.type} namespace="team" />);
  const label = 'Widget YAML · shared';
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: label })).value).toContain('before-rebind');

  const replacement = fixture(namespaced, 'team', 'after-rebind');
  replacement.record.reference.address.authority = 'local:replacement';
  publish([replacement]);
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(resolveAgain).toHaveBeenCalledTimes(1);
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect(resolveAgain).toHaveBeenCalledTimes(1);

  resolveAgain.mockImplementationOnce(async () => { authority = 'local:replacement'; });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh resource' }));
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: label })).value).toContain('after-rebind');
});

it('opens a cluster-scoped instance without a namespace and refuses a conflicting route', async () => {
  publish([fixture(cluster, undefined, 'cluster-manifest')]);
  const page = render(<Page type={cluster.type} />);
  const yaml = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'ClusterWidget YAML · shared' });
  expect(yaml.value).toContain('cluster-manifest');
  expect(runtime.useResolvedResourceTarget).toHaveBeenLastCalledWith(expect.objectContaining({ type: cluster.type, scope: [{ dimension: 'name', match: 'oneOf', values: [name] }] }));

  page.rerender(<Page type={cluster.type} namespace="team" />);
  expect(screen.getByText('The resource address does not match its scope.')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(runtime.useResources).toHaveBeenLastCalledWith(expect.objectContaining({ request: undefined }));
});

it('withholds a replay without a readable publication from a fresh CRD visit', () => {
  publish([fixture(namespaced, 'team', 'retained-manifest')], 'retained');
  render(<Page type={namespaced.type} namespace="team" />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('does not disclose a draft after catalog denial until the original UID is readable', async () => {
  const original = fixture(namespaced, 'team', 'original-manifest');
  const replacement = fixture(namespaced, 'team', 'replacement-manifest');
  publish([original]);
  const page = render(<Page type={namespaced.type} namespace="team" />);
  const yaml = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Widget YAML · shared' });
  fireEvent.change(yaml, { target: { value: yaml.value.replace('marker: original-manifest', 'marker: private-draft') } });
  expect(yaml.value).toContain('marker: private-draft');

  catalog({ code: 'FORBIDDEN', title: 'Denied', message: 'Catalog read denied' });
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect(screen.getByText(/do not have permission to read/)).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

  catalog();
  publish([replacement]);
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect(screen.getByText('Local draft unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

  publish([original], 'retained');
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

  publish([original]);
  page.rerender(<Page type={namespaced.type} namespace="team" />);
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Widget YAML · shared' })).value).toContain('marker: private-draft');
});
