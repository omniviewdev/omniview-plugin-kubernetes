import type * as kit from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { ContextV1 } from '../contract/v1';
import { hostRecord } from '../kinds/testing';

import { podDetail } from './data/object';
import * as data from './data/usePod';
import { usePodPage } from './usePodPage';

const kitSupport = vi.hoisted(() => ({ editors: true }));

vi.mock('@omniviewdev/runtime/ui/v1', async (importOriginal) => ({
  ...await importOriginal<typeof runtime>(),
  extensionRootOf: vi.fn(),
  resolveResourceSchema: vi.fn(),
  useConnectionMetadata: vi.fn(),
  useConnections: vi.fn(),
}));
vi.mock('./data/usePod', () => ({ usePod: vi.fn() }));

function SourceSurface({ uri, accessibleLabel, value, onChange, readOnly, schema, autoFocus }: {
  uri: string; accessibleLabel: string; value: string; onChange?: (value: string) => void; readOnly?: boolean; schema?: { $id: string }; autoFocus?: boolean;
}) {
  const model = useRef<{ uri: string; value: string; undo?: string }>({ uri, value });
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);
  useLayoutEffect(() => {
    const old = model.current;
    // Kit changed values are undoable on the same writable model, but a new URI starts fresh.
    if (old.uri !== uri) model.current = { uri, value };
    else if (old.value !== value) model.current = { uri, value, undo: readOnly ? undefined : old.value };
  }, [uri, value, readOnly]);
  return (
    <textarea
      ref={input}
      aria-label={accessibleLabel}
      value={value}
      readOnly={readOnly}
      data-schema={schema?.$id}
      onChange={(event) => {
        const next = event.currentTarget.value;
        model.current = { uri, value: next, undo: model.current.value };
        onChange?.(next);
      }}
      onKeyDown={(event) => {
        const undo = model.current.undo;
        if (event.key !== 'z' || !event.ctrlKey || undo === undefined || readOnly) return;
        event.preventDefault();
        model.current = { uri, value: undo };
        onChange?.(undo);
      }}
    />
  );
}

// The kit tests the Monaco surfaces; use editable controls at that boundary to drive actual Pod commands.
vi.mock('@omniviewdev/kit', async (importOriginal) => ({
  ...await importOriginal<typeof kit>(),
  get CodeEditor() { return kitSupport.editors ? SourceSurface : undefined; },
  DiffEditor: ({ accessibleLabel, original, modified, onChange }: {
    accessibleLabel: string; original: string; modified: string; onChange?: (value: string) => void;
  }) => (
    <>
      <pre aria-label="Original YAML">{original}</pre>
      <textarea aria-label={accessibleLabel} value={modified} readOnly={onChange === undefined} onChange={(event) => onChange?.(event.currentTarget.value)} />
    </>
  ),
  EditorWorkspace: ({ views, onViewChange, children, actions }: {
    views: readonly { label: string; value: string }[]; onViewChange: (view: string) => void; children: ReactNode; actions: ReactNode;
  }) => (
    <>
      {views.map(({ label, value }) => <button key={value} type="button" onClick={() => onViewChange(value)}>{label}</button>)}
      {actions}
      {children}
    </>
  ),
}));

const connection = 'kind-a-54c660ecd1';
const route = { connection, page: 'pod', params: { namespace: 'checkout', name: 'cart-api' } } satisfies ContextV1['route'];
const context: ContextV1 = { plugin: 'kubernetes', route };

function record(image = 'busybox:1', resourceVersion = '17', uid = 'pod-1'): runtime.HostRecord {
  const host = hostRecord({
    // Individual items from the API server's Pod LIST omit TypeMeta.
    metadata: { name: 'cart-api', namespace: 'checkout', uid, resourceVersion },
    spec: { containers: [{ name: 'app', image }] },
  });
  return { ...host, route: { connection }, record: { ...host.record, reference: { ...host.record.reference, incarnation: uid }, sourceRevision: resourceVersion } };
}

const initial = record();
const target: runtime.ResolvedResourceTarget = {
  targetId: initial.targetId,
  target: { route: initial.route, provider: 'kubernetes', authority: initial.record.reference.address.authority, type: 'k8s:/pods', representation: initial.record.representation.id, scope: [] },
  authority: { continuity: 'connectionLocal', limitations: [] },
  catalogRevision: 'catalog-1',
};
const settle = async () => undefined;

function present(host: runtime.HostRecord, overrides: Partial<data.PodView> = {}) {
  vi.mocked(data.usePod).mockReturnValue({
    state: { kind: 'loaded' }, failure: undefined, pod: podDetail(host), record: host, currentRecord: host, currentTarget: target,
    deleted: false, live: true, refreshing: false, connect: settle, retry: settle, refresh: settle,
    ...overrides,
  });
}

function admittedSchema(id = 'pod-schema') {
  return {
    type: 'k8s:/pods', target: { representation: initial.record.representation }, observation: id, status: 'available' as const,
    document: { documentId: id, schema: { $id: id, type: 'object' } },
  };
}

function Page({ selected = 'editor', label = 'Pod visit' }: { selected?: 'overview' | 'editor'; label?: string }) {
  const { source, unsaved } = usePodPage(context);
  const panel = source.view?.tabs[selected];
  return (
    <section aria-label={label}>
      <output aria-label="Unsaved draft">{unsaved ? 'Unsaved' : 'Clean'}</output>
      {source.state.kind === 'failed' && source.state.retry !== undefined ? (
        <button type="button" onClick={source.state.retry}>Retry Pod read</button>
      ) : null}
      {panel?.kind === 'custom' ? panel.content : <p>{selected === 'overview' ? 'Overview' : 'Pod unavailable'}</p>}
    </section>
  );
}

function source() {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML · cart-api' });
}

beforeEach(() => {
  kitSupport.editors = true;
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: connection, name: 'kind-a' }] } } as never);
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: false, transportAvailable: false, snapshot: undefined } as never);
  vi.mocked(runtime.resolveResourceSchema).mockReset().mockResolvedValue(admittedSchema());
  present(initial);
});

it('shows a clear unavailable state on a host without the editor kit', async () => {
  kitSupport.editors = false;
  render(<Page />);
  expect(await screen.findByText('This version of Omniview does not support the Pod editor.')).toBeVisible();
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();
});

it('opens YAML only inside Editor; checking and editing the normal diff stay local across section switches', async () => {
  const page = render(<Page selected="overview" />);
  const schema = vi.mocked(runtime.resolveResourceSchema);
  expect(schema).not.toHaveBeenCalled();
  page.rerender(<Page />);
  await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'pod-schema'));
  expect(schema).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target, representation: initial.record.representation }));
  expect(screen.getByRole('img', { name: 'Live source' })).toHaveAccessibleDescription(/follows the cluster/i);
  const saved = source().value;
  expect(saved).toContain('apiVersion: v1\nkind: Pod\n');
  fireEvent.change(source(), { target: { value: saved.replace('cart-api', 'other-name') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check changes' }));
  expect(screen.getByRole('img', { name: /local draft.*check failed/i })).toHaveAccessibleDescription(/keep the pod identity/i);
  expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/check failed.*keep the pod identity/i);
  fireEvent.change(source(), { target: { value: saved.replace('busybox:1', 'busybox:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check changes' }));
  expect(screen.getByRole('img', { name: /local draft.*local checks passed/i })).toHaveAccessibleDescription(/nothing was sent/i);
  expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/local checks passed/i);
  expect(screen.queryByRole('button', { name: /^Save/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  const review = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' });
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('busybox:1');
  fireEvent.change(review, { target: { value: review.value.replace('busybox:2', 'busybox:3') } });
  expect(screen.queryByRole('img', { name: /local checks passed/i })).not.toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Local draft' })).toHaveAccessibleDescription(/closing this window.*discards the draft/i);
  expect(schema).toHaveBeenCalledTimes(1);
  page.rerender(<Page selected="overview" />);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  expect(schema.mock.calls[0][0].signal?.aborted).toBe(true);
  page.rerender(<Page />);
  expect(source().value).toContain('busybox:3');
});

it('does not let Undo resurrect a previous live revision or replaced Pod', async () => {
  const page = render(<Page />);
  await screen.findByRole('textbox', { name: 'Pod YAML · cart-api' });
  for (const [image, revision, uid] of [['busybox:2', '18', 'pod-1'], ['busybox:3', '19', 'pod-2']]) {
    present(record(image, revision, uid));
    page.rerender(<Page />);
    fireEvent.keyDown(source(), { key: 'z', ctrlKey: true });
    expect(source().value).toContain(`image: ${image}`);
    expect(source().value).toContain(`uid: ${uid}`);
    expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
  }

  const saved = source().value;
  fireEvent.change(source(), { target: { value: saved.replace('busybox:3', 'local:1') } });
  fireEvent.keyDown(source(), { key: 'z', ctrlKey: true });
  expect(source().value).toBe(saved);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it('does not take focus from section navigation when Editor mounts', async () => {
  const page = render(<><button type="button">Section navigation</button><Page selected="overview" /></>);
  const navigation = screen.getByRole('button', { name: 'Section navigation' });
  navigation.focus();
  page.rerender(<><button type="button">Section navigation</button><Page /></>);
  await screen.findByRole('textbox', { name: 'Pod YAML · cart-api' });
  expect(navigation).toHaveFocus();
});

it('compares same-UID watch changes without rebasing and keeps a replaced Pod draft until confirmed reset', async () => {
  const page = render(<Page />);
  await screen.findByRole('textbox', { name: 'Pod YAML · cart-api' });
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  expect(source().value).toContain('local:2');
  fireEvent.click(screen.getByRole('button', { name: 'Compare with latest' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:2');
  expect(screen.getByRole('textbox', { name: 'Latest Pod YAML comparison · cart-api' })).toHaveAttribute('readonly');
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:2');
  fireEvent.click(screen.getByRole('button', { name: 'Reset from saved resource…' }));
  present(record('replaced:1', '19', 'pod-2'));
  page.rerender(<Page />);
  const expired = within(screen.getByRole('dialog', { name: 'Reset editor' }));
  fireEvent.click(expired.getByRole('button', { name: 'Reset' }));
  expect(expired.getByText('The saved Pod changed. Nothing was reset.')).toBeVisible();
  fireEvent.click(expired.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('button', { name: 'Compare with latest' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('busybox:1');
  expect(screen.getByRole('img', { name: /local draft.*pod replaced/i })).toHaveAccessibleDescription(/previous pod/i);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' }).value).toContain('local:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  fireEvent.click(screen.getByRole('button', { name: 'Reset from saved resource…' }));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Reset editor' })).getByRole('button', { name: 'Reset' }));
  expect(source().value).toContain('replaced:1');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it('preserves a local draft when the Pod disappears or access is denied', async () => {
  const page = render(<Page />);
  await screen.findByRole('textbox', { name: 'Pod YAML · cart-api' });
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  present(initial, { state: { kind: 'empty' }, pod: undefined, record: undefined, currentRecord: undefined, deleted: true });
  page.rerender(<Page />);
  expect(source().value).toContain('local:2');
  expect(screen.getByRole('img', { name: /local draft.*live source unavailable/i })).toHaveAccessibleDescription(/your draft is kept/i);
  present(initial, { failure: { kind: 'denied' }, currentRecord: undefined });
  page.rerender(<Page />);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByText('Access to the Pod is denied')).toBeVisible();
  present(initial, { state: { kind: 'denied' }, pod: undefined, record: undefined, currentRecord: undefined });
  page.rerender(<Page />);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  present(initial);
  page.rerender(<Page />);
  expect(source().value).toContain('local:2');
});

it('keeps the connection retry available while preserving a draft without its live Pod', async () => {
  const page = render(<Page />);
  await screen.findByRole('textbox', { name: 'Pod YAML · cart-api' });
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  const retry = vi.fn(settle);
  present(initial, { state: { kind: 'unreachable' }, pod: undefined, record: undefined, currentRecord: undefined, retry });
  page.rerender(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry Pod read' }));
  expect(retry).toHaveBeenCalledOnce();
  expect(source().value).toContain('local:2');
});

it('keeps two visits to the same Pod independent', async () => {
  render(<><Page label="First visit" /><Page label="Second visit" /></>);
  const first = within(screen.getByRole('region', { name: 'First visit' }));
  const second = within(screen.getByRole('region', { name: 'Second visit' }));
  const yaml = await first.findByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML · cart-api' });
  fireEvent.change(yaml, { target: { value: yaml.value.replace('busybox:1', 'local:2') } });
  expect(first.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  expect(second.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
  expect(second.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML · cart-api' }).value).toContain('busybox:1');
});

it('withdraws stale schema during mounted revalidation and ignores a response after leaving Editor', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof admittedSchema>>();
  const schema = vi.mocked(runtime.resolveResourceSchema);
  schema.mockResolvedValueOnce(admittedSchema()).mockReturnValueOnce(pending.promise);
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  try {
    const page = render(<Page />);
    await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'pod-schema'));
    now.mockReturnValue(41_000);
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(source()).not.toHaveAttribute('data-schema'));
    expect(schema).toHaveBeenCalledTimes(2);
    page.rerender(<Page selected="overview" />);
    expect(schema.mock.calls[1][0].signal?.aborted).toBe(true);
    await act(async () => { pending.resolve(admittedSchema('retired-schema')); });
    schema.mockResolvedValue(admittedSchema('fresh-schema'));
    page.rerender(<Page />);
    await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'fresh-schema'));
  } finally {
    now.mockRestore();
  }
});
