import * as kit from '@omniviewdev/kit';
import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { kindPages } from '../..';
import { hostRecord } from '../../testing';
import { useKindObject, type KindObjectView } from '../useKindObject';

// The Editor of a kind that is no workload: one that lives in no namespace, one that also has the Data tab, and the reasons for which one is only read.

const hostSupport = vi.hoisted(() => ({ runAction: vi.fn(), callAction: vi.fn() }));

vi.mock('@omniviewdev/runtime/ui/v2', async (importOriginal) => ({
  ...await importOriginal<typeof runtime>(),
  extensionRootOf: vi.fn(),
  useBinding: vi.fn(),
  useConnectionReadiness: vi.fn(),
  useConnectionMetadata: vi.fn(),
  useConnections: vi.fn(),
  runAction: hostSupport.runAction,
  callAction: hostSupport.callAction,
}));
vi.mock('../useKindObject', () => ({ useKindObject: vi.fn() }));
vi.mock('@omniviewdev/kit', async (importOriginal) => ({
  ...await importOriginal<typeof kit>(),
  CodeEditor: ({ accessibleLabel, value, onChange, readOnly }: kit.CodeEditorProps) => (
    <textarea aria-label={accessibleLabel} value={value} readOnly={readOnly} onChange={(event) => onChange?.(event.currentTarget.value)} />
  ),
  DiffEditor: () => null,
  EditorWorkspace: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const connection = 'kind-a-54c660ecd1';
const settle = async () => undefined;
const witness = Object.freeze({}) as runtime.ExtensionRootV1;

function record(type: string, body: { metadata: { name: string; namespace?: string; [key: string]: unknown } }): runtime.HostRecord {
  const host = hostRecord({ ...body, metadata: { uid: 'object-1', resourceVersion: '17', ...body.metadata } }, 'row', type);
  const { namespace } = body.metadata;
  const address = { ...host.record.reference.address, scope: namespace === undefined ? [] : [{ dimension: 'namespace', value: namespace }] };
  return { ...host, route: { connection }, record: { ...host.record, reference: { address, incarnation: 'object-1' }, sourceRevision: '17' } };
}

function present(host: runtime.HostRecord) {
  vi.mocked(useKindObject).mockReturnValue({
    state: { kind: 'loaded' }, failure: undefined, record: host, readableRecord: host, currentRecord: host,
    currentTarget: { targetId: host.targetId, target: { route: host.route, provider: 'kubernetes', authority: 'local:test', type: host.record.reference.address.type, representation: host.record.representation.id, scope: [] }, authority: { continuity: 'connectionLocal', limitations: [] }, catalogRevision: 'catalog-1' },
    deleted: false, withdrawn: false, live: true, refreshing: false, connect: settle, retry: settle, refresh: settle,
  } as KindObjectView);
}

function Page({ page, params }: { page: string; params: Record<string, string> }) {
  const definition = kindPages()[page];
  if (definition?.kind !== 'detail') throw new Error(`No detail page: ${page}`);
  const location: ContextV1 = { plugin: 'kubernetes', route: { connection, page, params } };
  const { source } = definition.usePage(location);
  const panel = source.view?.tabs.editor;
  return panel?.kind === 'custom' ? panel.content : null;
}

async function open(page: string, params: Record<string, string>) {
  render(<Page page={page} params={params} />);
  await act(() => vi.dynamicImportSettled());
}

const allows = (update: boolean) => hostSupport.callAction.mockResolvedValue({ kind: 'map', value: { update: { kind: 'bool', value: update } } });
const save = () => screen.getByRole('button', { name: 'Save changes' });

beforeEach(() => {
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: connection, name: 'kind-a' }] } } as never);
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: false, transportAvailable: false, snapshot: undefined } as never);
  vi.mocked(runtime.extensionRootOf).mockReset().mockReturnValue(witness);
  vi.mocked(runtime.useBinding).mockReset().mockReturnValue({ data: undefined, state: { phase: 'idle' }, refresh: settle } as never);
  hostSupport.runAction.mockReset().mockResolvedValue({ status: 'ok', value: { kind: 'null' } });
  hostSupport.callAction.mockReset();
  allows(true);
});

const role = () => record('k8s:rbac.authorization.k8s.io/clusterroles', { metadata: { name: 'reader', labels: { team: 'a' } } });

it('edits and saves an object that lives in no namespace', async () => {
  const host = role();
  present(host);
  await open('clusterrole', { name: 'reader' });
  const source = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'ClusterRole YAML · reader' });
  expect(source.value).toContain('kind: ClusterRole');
  fireEvent.change(source, { target: { value: source.value.replace('team: a', 'team: b') } });
  fireEvent.click(save());
  await waitFor(() => expect(hostSupport.runAction).toHaveBeenCalledOnce());
  const [{ request }] = hostSupport.runAction.mock.calls[0];
  expect(request.action).toBe('omniview/resource.apply.v1');
  expect(request.reference).toEqual(host.record.reference);
  const sent = runtime.valueToJSON(request.input) as { object: { metadata: Record<string, unknown> }; expectedRevision: string };
  expect(sent.expectedRevision).toBe('17');
  expect(sent.object.metadata).toMatchObject({ name: 'reader', labels: { team: 'b' } });
  expect(sent.object.metadata).not.toHaveProperty('namespace');
});

it('is read-only, with the words why, for a person the cluster does not let update the object', async () => {
  allows(false);
  present(role());
  await open('clusterrole', { name: 'reader' });
  expect(await screen.findByText('The cluster does not let you update this object.', { selector: 'p, p *' })).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'ClusterRole YAML · reader' })).toHaveAttribute('readonly');
  fireEvent.click(save());
  expect(hostSupport.runAction).not.toHaveBeenCalled();
  expect(hostSupport.callAction.mock.calls[0][0].request).toMatchObject({ action: 'kubernetes.data-access.v1', reference: role().record.reference });
});

it('is read-only for a Node, whatever the person may do', async () => {
  present(record('k8s:/nodes', { metadata: { name: 'worker' } }));
  await open('node', { name: 'worker' });
  expect(screen.getByRole('textbox', { name: 'Node YAML · worker' })).toHaveAttribute('readonly');
  expect(screen.getByText(/so its YAML is read-only/, { selector: 'p, p *' })).toBeVisible();
});

it('is read-only for an object a controller keeps, also in a kind that holds data', async () => {
  present(record('k8s:/configmaps', { metadata: { name: 'settings', namespace: 'kube-system' } }));
  await open('configmap', { namespace: 'kube-system', name: 'settings' });
  expect(screen.getByRole('textbox', { name: 'ConfigMap YAML · settings' })).toHaveAttribute('readonly');
  expect(screen.getByText('This object is in kube-system, a namespace of the control plane.', { selector: 'p, p *' })).toBeVisible();
});

it('shows a Secret without its values, read-only, and sends nothing', async () => {
  const secret = record('k8s:/secrets', { metadata: { name: 'login', namespace: 'shop' }, type: 'Opaque', data: { password: { size: 19 } } } as never);
  present({ ...secret, record: { ...secret.record, coverage: { kind: 'partial', paths: ['/data'], reason: 'Secret values are not sent' } } });
  await open('secret', { namespace: 'shop', name: 'login' });
  const source = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Secret YAML · login' });
  expect(source.value).toContain('kind: Secret');
  expect(source.value).toContain('password: "<hidden: 19 bytes>"');
  expect(source).toHaveAttribute('readonly');
  expect(screen.getByText('Values are not in this YAML. Read and change them in the Data tab.', { selector: 'p, p *' })).toBeVisible();
  fireEvent.click(save());
  expect(hostSupport.runAction).not.toHaveBeenCalled();
});

it('starts no draft of a Secret even from a record that says it is whole, and shows none of what it holds', async () => {
  present(record('k8s:/secrets', { metadata: { name: 'login', namespace: 'shop' }, data: { password: 'canary-value' } } as never));
  await open('secret', { namespace: 'shop', name: 'login' });
  const source = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Secret YAML · login' });
  expect(source).toHaveAttribute('readonly');
  expect(document.body.innerHTML).not.toContain('canary');
  expect(source.value).not.toContain('canary');
});
