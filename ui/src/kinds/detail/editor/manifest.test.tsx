import * as kit from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { detailTarget, kindPages, WORKLOADS } from '../..';
import type { ContextV1, PageV1, PanelHostV1 } from '../../../contract/v1';
import { podPage } from '../../../pod';
import { podDetail } from '../../../pod/data/object';
import * as data from '../../../pod/data/usePod';
import { listDefinition } from '../../list';
import { serviceAccountDefinition } from '../../serviceaccounts/definition';
import { hostRecord } from '../../testing';

const kitSupport = vi.hoisted(() => ({ editors: true, presentation: true }));

vi.mock('@omniviewdev/runtime/ui/v1', async (importOriginal) => ({
  ...await importOriginal<typeof runtime>(),
  extensionRootOf: vi.fn(),
  resolveResourceSchema: vi.fn(),
  useConnectionReadiness: vi.fn(),
  useConnectionMetadata: vi.fn(),
  useConnections: vi.fn(),
  useResolvedResourceTarget: vi.fn(),
  useResources: vi.fn(),
  useResourceTypes: vi.fn(),
}));
vi.mock('../../../pod/data/usePod', () => ({ usePod: vi.fn() }));

function SourceSurface({ uri, accessibleLabel, value, onChange, readOnly, schema, autoFocus, presentation }: kit.CodeEditorProps) {
  const model = useRef<{ uri: string; value: string; undo?: string }>({ uri, value });
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);
  useLayoutEffect(() => {
    const old = model.current;
    // Kit changed values are undoable on the same writable model, but a new URI starts fresh.
    if (old.uri !== uri) model.current = { uri, value };
    else if (old.value !== value) model.current = { uri, value, undo: readOnly ? undefined : old.value };
  }, [uri, value, readOnly]);
  const marks = presentation?.value === value ? presentation.marks : undefined;
  const lines = marks?.length ? value.split('\n') : undefined;
  return (
    <>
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
      {marks?.length ? (
        <ul aria-label="Annotated YAML fields">
          {marks.map((mark) => (
            <li key={mark.startLineNumber}>
              <code>{lines?.[mark.startLineNumber - 1]?.trim()}</code>{' '}
              {mark.label}{mark.localChange ? ' · Locally changed' : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function PresentingSourceSurface(props: kit.CodeEditorProps) {
  return <SourceSurface {...props} />;
}
PresentingSourceSurface.supportsPresentation = true;

// The kit tests the Monaco surfaces; use editable controls at that boundary to drive actual editor commands.
vi.mock('@omniviewdev/kit', async (importOriginal) => ({
  ...await importOriginal<typeof kit>(),
  get CodeEditor() {
    return kitSupport.editors ? kitSupport.presentation ? PresentingSourceSurface : SourceSurface : undefined;
  },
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
const primaryConnection = { id: connection, name: 'kind-a' };
const fallbackConnection = { id: 'kind-b-4c59cd0ef6', name: 'kind-b' };
const route = { connection, page: 'pod', params: { namespace: 'checkout', name: 'cart-api' } } satisfies ContextV1['route'];
const context: ContextV1 = { plugin: 'kubernetes', route };
const pages: Readonly<Record<string, PageV1>> = { ...kindPages(), pod: podPage };

function record(image = 'busybox:1', resourceVersion = '17', uid = 'pod-1', managedFields?: unknown): runtime.HostRecord {
  const host = hostRecord({
    // Individual items from the API server's Pod LIST omit TypeMeta.
    metadata: { name: 'cart-api', namespace: 'checkout', uid, resourceVersion, ...(managedFields === undefined ? {} : { managedFields }) },
    spec: { containers: [{ name: 'app', image }] },
  });
  return { ...host, route: { connection }, record: { ...host.record, reference: { ...host.record.reference, incarnation: uid }, sourceRevision: resourceVersion } };
}

const initial = record();
const liveWitness = Object.freeze({}) as runtime.ExtensionRootV1;
const target: runtime.ResolvedResourceTarget = {
  targetId: initial.targetId,
  target: { route: initial.route, provider: 'kubernetes', authority: initial.record.reference.address.authority, type: 'k8s:/pods', representation: initial.record.representation.id, scope: [] },
  authority: { continuity: 'connectionLocal', limitations: [] },
  catalogRevision: 'catalog-1',
};
const settle = async () => undefined;

function setConnections(...listed: readonly { id: string; name: string }[]) {
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: listed } } as never);
}

function present(host: runtime.HostRecord, overrides: Partial<data.PodView> = {}) {
  vi.mocked(data.usePod).mockReturnValue({
    state: { kind: 'loaded' }, failure: undefined, pod: podDetail(host), record: host, readableRecord: host, currentRecord: host, currentTarget: target,
    deleted: false, live: true, refreshing: false, connect: settle, retry: settle, refresh: settle,
    ...overrides,
  });
}

function admittedSchema(id = 'pod-schema', host = initial) {
  return {
    type: host.record.reference.address.type, target: { representation: host.record.representation }, observation: id, status: 'available' as const,
    document: { documentId: id, schema: { $id: id, type: 'object' } },
  };
}

function Page({ selected = 'editor', label = 'Pod visit', location = context }: {
  selected?: 'overview' | 'editor'; label?: string; location?: ContextV1;
}) {
  const page = pages[location.route.page];
  if (page?.kind !== 'detail') throw new Error(`No detail page: ${location.route.page}`);
  const { usePage } = page;
  const { scope, source, unsaved } = usePage(location);
  const panel = source.view?.tabs[selected];
  const commands = source.view?.commands;
  return (
    <section aria-label={label}>
      <output aria-label="Detail connection">{scope?.find((face) => face.role === 'connection')?.text}</output>
      <output aria-label="Unsaved draft">{unsaved ? 'Unsaved' : 'Clean'}</output>
      {source.state.kind === 'failed' && source.state.retry !== undefined ? (
        <button type="button" onClick={source.state.retry}>Retry Pod read</button>
      ) : null}
      {source.state.kind === 'not-found' ? (
        <section aria-label="Resource not found">
          <h2>{source.state.title}</h2>
          <p>{source.state.message}</p>
        </section>
      ) : panel?.kind === 'custom' || panel?.kind === 'manifest-editor' ? panel.content : panel?.kind === 'overview' ? (
        <section aria-label="Overview">
          {[commands?.primary, ...commands?.secondary ?? []].map((command) => command && (
            <button key={command.id} type="button" onClick={command.onSelect} disabled={command.disabledReason !== undefined}>{command.label}</button>
          ))}
        </section>
      ) : null}
    </section>
  );
}

function settleEditorMount() {
  // Let the actual lazy import and React's Suspense retry finish before querying the editor.
  return act(() => vi.dynamicImportSettled());
}

async function mountEditor(content: ReactNode) {
  const mounted = render(content);
  await settleEditorMount();
  return mounted;
}

function source() {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML · cart-api' });
}

beforeEach(() => {
  kitSupport.editors = true;
  kitSupport.presentation = true;
  setConnections(primaryConnection);
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: false, transportAvailable: false, snapshot: undefined } as never);
  vi.mocked(runtime.extensionRootOf).mockReset().mockReturnValue(liveWitness);
  vi.mocked(runtime.resolveResourceSchema).mockReset().mockResolvedValue(admittedSchema());
  present(initial);
});

it('uses recorded managers for local edits and only shows their marks in YAML', async () => {
  const { rerender } = await mountEditor(<kit.MenuHost><Page /></kit.MenuHost>);
  expect(source()).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Field managers' })).not.toBeInTheDocument();

  const fieldsV1 = { 'f:spec': { 'f:containers': { 'k:{"name":"app"}': { 'f:image': {} } } } };
  const claim = { apiVersion: 'v1', fieldsType: 'FieldsV1', fieldsV1 };
  present(record('busybox:1', '18', 'pod-1', [
    { ...claim, manager: 'workflow-a', operation: 'Apply' },
    { ...claim, manager: 'workflow-b', operation: 'Update' },
    { ...claim, manager: 'older-workflow', apiVersion: 'v1beta1', operation: 'Update' },
  ]));
  rerender(<kit.MenuHost><Page /></kit.MenuHost>);

  const trigger = screen.getByRole('button', { name: 'Field managers' });
  expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const menu = screen.getByRole('menu', { name: 'Field managers' });
  expect(within(menu).getByRole('group', { name: 'Partial field ownership' })).toBeInTheDocument();
  expect(within(menu).getByRole('menuitemradio', { name: 'Off' })).toBeChecked();
  fireEvent.keyDown(document.activeElement ?? menu, { key: 'Escape' });
  expect(trigger).toHaveFocus();
  expect(menu).not.toBeInTheDocument();

  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'workflow-a' }));
  expect(trigger).toHaveAccessibleName('Field managers: workflow-a');
  expect(trigger).toHaveTextContent('workflow-a');
  const marks = () => screen.queryByRole('list', { name: 'Annotated YAML fields' });
  expect(marks()).toHaveTextContent('workflow-a — Apply');
  expect(marks()).toHaveTextContent('workflow-b — Update');
  expect(marks()).not.toHaveTextContent('older-workflow');
  expect(source().value).toContain('managedFields:');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');

  const edited = source().value.replace('manager: workflow-a', 'manager: local-only')
    .replace(/^([ \t]*)image: busybox:1$/m, '$1# Move the image field\n$1image: busybox:2');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.change(source(), { target: { value: edited } });
    expect(marks()).not.toBeInTheDocument();
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(marks()).toHaveTextContent('Locally changed');
  expect(marks()).toHaveTextContent('image: busybox:2');
  expect(marks()).toHaveTextContent('workflow-a — Apply');
  expect(marks()).not.toHaveTextContent('local-only');

  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.queryByRole('button', { name: /^Field managers/ })).not.toBeInTheDocument();
  expect(marks()).not.toBeInTheDocument();
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('manager: workflow-a');
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  expect(marks()).toHaveTextContent('Locally changed');

  present(record('busybox:3', '19', 'pod-1', [{ ...claim, manager: 'new-live-workflow', operation: 'Update' }]));
  rerender(<kit.MenuHost><Page /></kit.MenuHost>);
  expect(marks()).toHaveTextContent('workflow-a — Apply');

  fireEvent.click(screen.getByRole('button', { name: 'Field managers: workflow-a' }));
  expect(screen.getByRole('menuitemradio', { name: 'workflow-a' })).toBeChecked();
  expect(screen.queryByRole('menuitemradio', { name: 'new-live-workflow' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Off' }));
  expect(screen.getByRole('button', { name: 'Field managers' })).not.toHaveTextContent('workflow-a');
  expect(marks()).not.toBeInTheDocument();
  expect(source().value).toContain('image: busybox:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('keeps source and review working on hosts without editor presentation', async () => {
  kitSupport.presentation = false;
  present(record('busybox:1', '17', 'pod-1', [{
    manager: 'workflow-a', apiVersion: 'v1', operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1: { 'f:spec': {} },
  }]));
  await mountEditor(<kit.MenuHost><Page /></kit.MenuHost>);
  expect(screen.queryByRole('button', { name: 'Field managers' })).not.toBeInTheDocument();

  fireEvent.change(source(), { target: { value: source().value.replace('image: busybox:1', 'image: busybox:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('manager: workflow-a');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' }).value).toContain('image: busybox:2');
});

it('shows a clear unavailable state on a host without the editor kit', async () => {
  kitSupport.editors = false;
  await mountEditor(<Page />);
  expect(screen.getByText('This version of Omniview does not support the Pod editor.')).toBeVisible();
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();
});

it('opens YAML only inside Editor; checking and editing the normal diff stay local across section switches', async () => {
  const page = render(<Page selected="overview" />);
  const schema = vi.mocked(runtime.resolveResourceSchema);
  expect(schema).not.toHaveBeenCalled();
  page.rerender(<Page />);
  await settleEditorMount();
  await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'pod-schema'));
  expect(schema).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target, representation: initial.record.representation }));
  const live = screen.getByRole('img', { name: 'Live source' });
  expect(live).toHaveTextContent(/^Live$/);
  expect(live).not.toHaveAccessibleDescription();
  const saved = source().value;
  expect(saved).toContain('apiVersion: v1\nkind: Pod\n');
  fireEvent.change(source(), { target: { value: saved.replace('cart-api', 'other-name') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(screen.getByRole('img', { name: /local draft.*check failed/i })).toHaveAccessibleDescription(/keep the pod identity/i);
  expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/check failed.*keep the pod identity/i);
  fireEvent.change(source(), { target: { value: saved.replace('busybox:1', 'busybox:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(screen.getByRole('img', { name: /local draft.*local checks passed/i })).toHaveAccessibleDescription(/nothing was sent/i);
  expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/local checks passed/i);
  expect(screen.queryByRole('button', { name: /^Save/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Preview on cluster' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  const review = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' });
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('busybox:1');
  fireEvent.change(review, { target: { value: review.value.replace('busybox:2', 'busybox:3') } });
  expect(screen.queryByRole('img', { name: /local checks passed/i })).not.toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Local draft' })).toHaveAccessibleDescription(/closing this tab.*discards the draft/i);
  expect(schema).toHaveBeenCalledTimes(1);
  page.rerender(<Page selected="overview" />);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  expect(schema.mock.calls[0][0].signal?.aborted).toBe(true);
  page.rerender(<Page />);
  await settleEditorMount();
  expect(source().value).toContain('busybox:3');
});

it('keeps the fallback draft local when the inline editor surface cannot open', async () => {
  const reviewResourceChange = vi.fn<NonNullable<ContextV1['reviewResourceChange']>>();
  present(initial, { canPreviewApply: true });
  await mountEditor(<Page location={{ ...context, inlineResourceEditor: true, reviewResourceChange }} />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'busybox:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(source().value).toContain('busybox:2');
  expect(screen.queryByRole('button', { name: 'Preview on cluster' })).not.toBeInTheDocument();
  expect(reviewResourceChange).not.toHaveBeenCalled();
});

it.each(['applied', 'outcome-unknown'] as const)('preserves later edits after a %s acknowledgement', async result => {
  const pending = Promise.withResolvers<typeof result>();
  const reviewResourceChange = vi.fn<NonNullable<ContextV1['reviewResourceChange']>>(async () => pending.promise);
  present(initial, { canPreviewApply: true });
  await mountEditor(<Page location={{ ...context, reviewResourceChange }} />);
  const preview = screen.getByRole('button', { name: 'Preview on cluster' });
  expect(preview).toHaveAttribute('aria-disabled', 'true');
  const text = source().value.replace('spec:\n', 'spec:\n  exact: 9223372036854775807\n');
  fireEvent.change(source(), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(reviewResourceChange).not.toHaveBeenCalled();
  fireEvent.click(preview);
  const [record, input, signal] = reviewResourceChange.mock.calls[0];
  expect(record).toBe(initial);
  expect(input).toMatchObject({ kind: 'map', value: { spec: { kind: 'map', value: { exact: { kind: 'int64', value: '9223372036854775807' } } } } });
  expect(screen.queryByRole('button', { name: 'Apply changes' })).not.toBeInTheDocument();

  fireEvent.change(source(), { target: { value: text.replace('busybox:1', 'busybox:2') } });
  expect(signal.aborted).toBe(true);
  await act(async () => { pending.resolve(result); });
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  expect(source().value).toContain('busybox:2');
  expect(preview).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByRole('button', { name: 'Compare with latest' })).toBeEnabled();
});

it.each(['conflict', 'outcome-unknown'] as const)('requires a new baseline, check and preview after %s', async result => {
  const reviewResourceChange = vi.fn<NonNullable<ContextV1['reviewResourceChange']>>()
    .mockResolvedValueOnce(result).mockResolvedValueOnce('cancelled');
  present(initial, { canPreviewApply: true });
  const location = { ...context, reviewResourceChange };
  const page = await mountEditor(<Page location={location} />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  fireEvent.click(screen.getByRole('button', { name: 'Preview on cluster' }));
  await waitFor(() => expect(screen.getByRole('status', { name: 'Pod editor feedback' }))
    .toHaveTextContent(result === 'conflict' ? 'Apply conflict' : 'Apply outcome unknown'));
  const updated = record('busybox:1', '18');
  const body = runtime.jsonToValue({
    metadata: { name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '18', labels: { remote: 'kept' } },
    spec: { containers: [{ name: 'app', image: 'busybox:1' }] },
  });
  const latest = { ...updated, record: { ...updated.record, body } };
  present(latest, { canPreviewApply: true });
  page.rerender(<Page location={location} />);
  expect(screen.getByRole('button', { name: 'Preview on cluster' })).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Compare with latest' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote: kept');
  expect(reviewResourceChange).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Rebase draft' }));
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  expect(source().value).toContain('resourceVersion: "18"');
  expect(source().value).toContain('remote: kept');
  expect(source().value).toContain('image: local:2');
  const preview = screen.getByRole('button', { name: 'Preview on cluster' });
  expect(preview).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  await act(async () => { fireEvent.click(preview); });
  expect(reviewResourceChange.mock.calls[1][0]).toBe(latest);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('does not let Undo resurrect a previous live revision or replaced Pod', async () => {
  const page = await mountEditor(<Page />);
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
  await settleEditorMount();
  expect(source()).toBeVisible();
  expect(navigation).toHaveFocus();
});

it('compares same-UID watch changes without rebasing and keeps a replaced Pod draft until confirmed reset', async () => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  expect(source().value).toContain('local:2');
  fireEvent.click(screen.getByRole('button', { name: 'Compare with latest' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:2');
  expect(screen.getByRole('textbox', { name: 'Latest Pod YAML comparison · cart-api' })).toHaveAttribute('readonly');
  const comparison = screen.getByRole('img', { name: /local draft.*read-only comparison/i });
  expect(within(comparison).getByText('Read-only')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  expect(screen.getByRole('img', { name: 'Local draft · Live Pod changed' })).toHaveTextContent(/^Draft$/);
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

it('does not reveal a clean Pod manifest replayed after a 403', async () => {
  const page = await mountEditor(<Page />);
  expect(source().value).toContain('busybox:1');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');

  present(initial, { failure: { kind: 'denied' }, readableRecord: undefined, currentRecord: undefined });
  page.rerender(<Page />);
  expect(screen.getByText('Access to the Pod is denied')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

  setConnections(fallbackConnection);
  const other = { ...record('other:1', '18', 'pod-b'), route: { connection: fallbackConnection.id } };
  present(other);
  page.rerender(<Page />);
  await settleEditorMount();
  expect(screen.getByLabelText('Detail connection')).toHaveTextContent('kind-b');
  expect(source()).toHaveAttribute('readonly');
  expect(source().value).toContain('other:1');

  setConnections(primaryConnection, fallbackConnection);
  present(initial, { readableRecord: undefined, currentRecord: undefined });
  page.rerender(<Page />);
  expect(screen.getByLabelText('Detail connection')).toHaveTextContent('kind-a');
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');

  present(record('fresh:1', '19'));
  page.rerender(<Page />);
  await settleEditorMount();
  expect(source().value).toContain('fresh:1');
});

it.each([
  ['a 401', 'needs-sign-in', 'Sign in to open the Pod editor'],
  ['a 403', 'denied', 'Access to the Pod is denied'],
] as const)('keeps the draft private after %s until a readable Pod returns', async (_label, kind, title) => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  present(initial, { failure: { kind }, readableRecord: undefined, currentRecord: undefined });
  page.rerender(<Page />);
  expect(screen.getByText(title)).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Original YAML')).not.toBeInTheDocument();

  const noPod = { pod: undefined, record: undefined, readableRecord: undefined, currentRecord: undefined };
  for (const state of [{ kind }, { kind: 'connecting' }, { kind: 'loading' }] as const) {
    present(initial, { ...noPod, state });
    page.rerender(<Page />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  }

  present(initial, { readableRecord: undefined, currentRecord: undefined });
  page.rerender(<Page />);
  expect(screen.getByText('Local draft unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

  present(record('remote:1', '18'), { currentRecord: undefined, currentTarget: undefined, live: false });
  page.rerender(<Page />);
  await settleEditorMount();
  expect(source().value).toContain('local:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('keeps the deletion receipt and does not reopen its draft on a replacement Pod', async () => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  present(initial, {
    state: { kind: 'empty' }, pod: undefined, record: undefined, readableRecord: undefined, currentRecord: undefined, deleted: true,
  });
  page.rerender(<Page />);
  expect(screen.getByRole('heading', { name: 'cart-api was deleted' })).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');

  present(record('replacement:1', '18', 'pod-2'));
  page.rerender(<Page />);
  expect(screen.getByText('Local draft unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it.each([
  ['retired', undefined],
  ['renewed', Object.freeze({}) as runtime.ExtensionRootV1],
] as const)('does not reset a draft when its saved witness is %s before React hears', async (_event, witness) => {
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Reset from saved resource…' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Reset editor' }));
  expect(dialog.queryByText(/nothing was reset/i)).not.toBeInTheDocument();

  vi.mocked(runtime.extensionRootOf).mockReturnValue(witness);
  fireEvent.click(dialog.getByRole('button', { name: 'Reset' }));
  expect(dialog.getByText('The saved Pod changed. Nothing was reset.')).toBeVisible();
  expect(source().value).toContain('local:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('keeps retry and the draft without exposing the draft until a new readable receipt arrives', async () => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  const retry = vi.fn(settle);
  present(initial, { state: { kind: 'unreachable' }, pod: undefined, record: undefined, readableRecord: undefined, currentRecord: undefined, retry });
  page.rerender(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry Pod read' }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  present(record('restored:1', '18'));
  page.rerender(<Page />);
  await settleEditorMount();
  expect(source().value).toContain('local:2');
});

it('keeps two visits to the same Pod independent', async () => {
  await mountEditor(<><Page label="First visit" /><Page label="Second visit" /></>);
  const first = within(screen.getByRole('region', { name: 'First visit' }));
  const second = within(screen.getByRole('region', { name: 'Second visit' }));
  const yaml = first.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML · cart-api' });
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
    const page = await mountEditor(<Page />);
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
    await settleEditorMount();
    await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'fresh-schema'));
  } finally {
    now.mockRestore();
  }
});

const workloadPages = WORKLOADS.map(({ kind, type, detail }) => {
  if (detail === undefined) throw new Error(`${kind} has no detail route`);
  return { page: detail.page, kind, type };
});

const at = (page: string): ContextV1 => ({ ...context, route: { ...route, page } });

function workload(type: string, resourceVersion = '17', track = 'saved'): runtime.HostRecord {
  const uid = 'workload-1';
  const host = hostRecord({
    metadata: { ...route.params, uid, resourceVersion, labels: { track } },
    spec: { replicas: 1 },
    status: { replicas: 1 },
  }, undefined, type);
  return { ...host, route: { connection }, record: { ...host.record, reference: { ...host.record.reference, incarnation: uid }, sourceRevision: resourceVersion } };
}

function following(host: runtime.HostRecord, {
  capability = true, apply = false, live = true, acquired = true, readable = true, denied = false,
  representation = host.record.representation.id, modelRepresentation,
}: {
  capability?: boolean;
  apply?: boolean;
  live?: boolean;
  acquired?: boolean;
  readable?: boolean;
  denied?: boolean;
  representation?: string;
  modelRepresentation?: string;
} = {}): runtime.ResolvedResourceTarget {
  const { address } = host.record.reference;
  const scope = [
    ...address.scope.map(({ dimension, value }) => ({ dimension, match: 'oneOf' as const, values: [value] })),
    { dimension: 'name', match: 'oneOf', values: [address.id] },
  ] as const;
  const exact: runtime.ResolvedResourceTarget = {
    ...target,
    target: { route: host.route, provider: address.provider, authority: address.authority, type: address.type, representation, scope },
  };
  vi.mocked(runtime.useConnectionReadiness).mockReturnValue({ phase: 'connected', connect: settle } as never);
  vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: {
    data: [{ type: address.type, modelRepresentation, capabilities: [
      { operation: 'enumerate' }, ...(capability ? [{ operation: 'sourceUpdates' }] : []), ...(apply ? [{ operation: 'apply', scope }] : []),
    ] }],
  } } as never);
  vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: exact } as never);
  const data = { records: [host], view: { viewGeneration: 'snapshot', readableGeneration: readable && !denied ? 'snapshot' : undefined } };
  vi.mocked(runtime.useResources).mockImplementation(({ live: watch }) => ({
    resources: { data, isSuccess: true, refetch: settle },
    acquired: { page: data },
    source: denied ? { state: 'failed', error: { code: 'FORBIDDEN', title: 'Denied', message: 'Access refused' } } : undefined,
    isLive: !denied && watch && live,
    isSynced: !denied,
    isAcquiredRequestCurrent: acquired,
  } as never));
  return exact;
}

it('keeps a shared revoked source hidden in a new visit until a readable snapshot returns', async () => {
  const host = workload('k8s:apps/deployments');
  const location = at('deployment');
  const yamlName = 'Deployment YAML · cart-api';
  const visits = (second: boolean) => (
    <>
      <Page location={location} label="Existing visit" />
      {second ? <Page location={location} label="New visit" /> : null}
    </>
  );
  following(host);
  const page = await mountEditor(visits(false));
  const first = within(screen.getByRole('region', { name: 'Existing visit' }));
  expect(first.getByRole<HTMLTextAreaElement>('textbox', { name: yamlName }).value).toContain('track: saved');

  following(host, { denied: true });
  page.rerender(visits(false));
  expect(first.getByText('Access to the Deployment is denied')).toBeVisible();

  following(host, { readable: false });
  page.rerender(visits(true));
  await settleEditorMount();
  const second = within(screen.getByRole('region', { name: 'New visit' }));
  for (const visit of [first, second]) {
    expect(visit.getByText('Manifest unavailable')).toBeVisible();
    expect(visit.queryByRole('textbox', { name: yamlName })).not.toBeInTheDocument();
  }

  following(workload('k8s:apps/deployments', '18', 'fresh'), { live: false });
  page.rerender(visits(true));
  await settleEditorMount();
  for (const visit of [first, second]) {
    const yaml = visit.getByRole<HTMLTextAreaElement>('textbox', { name: yamlName });
    expect(yaml).toHaveAttribute('readonly');
    expect(yaml.value).toContain('track: fresh');
  }
});

it.each([
  ['pod', 'Pod'],
  ['deployment', 'Deployment'],
] as const)('does not show a %s draft under a fallback connection', async (pageName, kind) => {
  const isPod = pageName === 'pod';
  const held = isPod ? initial : workload('k8s:apps/deployments');
  const display = isPod ? present : following;
  display(held);
  const location = at(pageName);
  const page = await mountEditor(<Page location={location} />);
  const yaml = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: `${kind} YAML · cart-api` });
  const draft = `${yaml().value}# Draft on the original connection\n`;
  fireEvent.change(yaml(), { target: { value: draft } });

  setConnections(fallbackConnection);
  const other = isPod ? record('other:1', '18', 'pod-b') : workload('k8s:apps/deployments', '18', 'fallback');
  display({ ...other, route: { connection: fallbackConnection.id } });
  page.rerender(<Page location={location} />);
  expect(screen.getByLabelText('Detail connection')).toHaveTextContent('kind-b');
  expect(screen.getByText('This draft belongs to the original connection.')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');

  setConnections(primaryConnection, fallbackConnection);
  display(held);
  page.rerender(<Page location={location} />);
  await settleEditorMount();
  expect(screen.getByLabelText('Detail connection')).toHaveTextContent('kind-a');
  expect(yaml().value).toBe(draft);
});

it.each(workloadPages)('opens the exact $kind source without loading it on Overview', async ({ page, kind, type }) => {
  const host = page === 'pod' ? initial : workload(type);
  const apiVersion = host.record.representation.id.slice('kubernetes.object.v1/'.length);
  const exact = page === 'pod' ? target : following(host);
  const schema = vi.mocked(runtime.resolveResourceSchema);
  schema.mockResolvedValue(admittedSchema('workload-schema', host));
  const location = at(page);
  const mounted = render(<Page location={location} selected="overview" />);
  expect(screen.getByRole('region', { name: 'Overview' })).toBeVisible();
  expect(schema).not.toHaveBeenCalled();
  mounted.rerender(<Page location={location} />);
  await settleEditorMount();
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: `${kind} YAML · cart-api` });
  expect(yaml.value).toContain(`apiVersion: ${apiVersion}\nkind: ${kind}\n`);
  expect(yaml).not.toHaveAttribute('readonly');
  await waitFor(() => expect(yaml).toHaveAttribute('data-schema', 'workload-schema'));
  expect(schema).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: exact, representation: host.record.representation }));
});

it.each([
  ['a snapshot without source updates', { capability: false }],
  ['a finished snapshot despite advertised updates', { live: false }],
] as const)('shows %s as read-only with no schema demand', async (_case, options) => {
  following(workload('k8s:apps/deployments'), options);
  await mountEditor(<Page location={at('deployment')} />);
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Deployment YAML · cart-api' });
  expect(yaml).toHaveAttribute('readonly');
  expect(screen.getByRole('img', { name: 'Read-only source' })).toHaveTextContent(/^Read-only$/);
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();
});

it.each([
  ['a retained acquisition', { acquired: false }],
  ['an observation outside the bound representation', { representation: 'kubernetes.object.v1/apps/v1beta1' }],
] as const)('withholds %s without requesting schema', async (_case, options) => {
  following(workload('k8s:apps/deployments'), options);
  await mountEditor(<Page location={at('deployment')} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Deployment YAML · cart-api' })).not.toBeInTheDocument();
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();
});

it('neither starts nor checks a draft from the retained rows of a following view with a sequence gap', async () => {
  const host = workload('k8s:apps/deployments');
  const location = at('deployment');
  following(host, { readable: false });
  const page = await mountEditor(<Page location={location} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Deployment YAML · cart-api' })).not.toBeInTheDocument();
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();

  following(host);
  page.rerender(<Page location={location} />);
  await settleEditorMount();
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Deployment YAML · cart-api' });
  expect(yaml).not.toHaveAttribute('readonly');
  fireEvent.change(yaml, { target: { value: yaml.value.replace('track: saved', 'track: local') } });
  following(host, { readable: false });
  page.rerender(<Page location={location} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  following(host);
  page.rerender(<Page location={location} />);
  await settleEditorMount();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Deployment YAML · cart-api' }).value).toContain('track: local');
});

it.each(['partial raw', 'complete model'])('shows a %s workload without inventing TypeMeta or opening a draft', async (format) => {
  const host = workload('k8s:batch/jobs');
  const observed = { ...host, record: format === 'partial raw'
    ? { ...host.record, coverage: { kind: 'partial', paths: ['/spec/template'] } }
    : { ...host.record, representation: { id: 'kubernetes.model.v1/batch/v1', revision: 'kubernetes.model.v1/batch/v1' } },
  };
  following(observed);
  await mountEditor(<Page location={at('job')} />);
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Job YAML · cart-api' });
  expect(yaml).toHaveAttribute('readonly');
  expect(yaml.value).toContain('resourceVersion: "17"');
  expect(yaml.value).not.toMatch(/^(?:apiVersion|kind):/m);
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();
});

it('keeps the Deployment Logs action on the live resource while a draft stays local', async () => {
  const host = workload('k8s:apps/deployments');
  following(host);
  const open = vi.fn<PanelHostV1['logs']['open']>(() => ({ id: 'logs-1', close: vi.fn() }));
  const location = { ...at('deployment'), panel: { logs: { open } } };
  const mounted = await mountEditor(<Page location={location} />);
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Deployment YAML · cart-api' });
  fireEvent.change(yaml, { target: { value: yaml.value.replace('track: saved', 'track: local') } });
  expect(screen.getByRole('img', { name: 'Local draft' })).toHaveTextContent(/^Draft$/);
  expect(open).not.toHaveBeenCalled();
  mounted.rerender(<Page location={location} selected="overview" />);
  fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    resource: expect.objectContaining({ route: location.route, kind: 'Deployment' }),
  }));
  mounted.rerender(<Page location={location} />);
  await settleEditorMount();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Deployment YAML · cart-api' }).value).toContain('track: local');
});

it('does not reset a batch draft against a revision newer than the confirmation', async () => {
  following(workload('k8s:batch/cronjobs'));
  const location = at('cronjob');
  const mounted = await mountEditor(<Page location={location} />);
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'CronJob YAML · cart-api' });
  fireEvent.change(yaml, { target: { value: yaml.value.replace('track: saved', 'track: local') } });
  fireEvent.click(screen.getByRole('button', { name: 'Reset from saved resource…' }));
  following(workload('k8s:batch/cronjobs', '18', 'latest'));
  mounted.rerender(<Page location={location} />);
  const dialog = within(screen.getByRole('dialog', { name: 'Reset editor' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Reset' }));
  expect(dialog.getByText('The saved CronJob changed. Nothing was reset.')).toBeVisible();
  expect(yaml.value).toContain('track: local');
  expect(yaml.value).toContain('resourceVersion: "17"');
});

function nativeRecord(type: string, fields: Readonly<Record<string, unknown>>, { name, namespace }: { name: string; namespace?: string } = route.params): runtime.HostRecord {
  const uid = 'native-original';
  const resourceVersion = '17';
  const metadata = { name, ...(namespace === undefined ? {} : { namespace }), uid, resourceVersion };
  const host = hostRecord({ metadata, ...fields }, undefined, type);
  const reference = host.record.reference;
  return {
    ...host, route: { connection },
    record: {
      ...host.record, sourceRevision: resourceVersion,
      reference: { ...reference, incarnation: uid, address: { ...reference.address, scope: namespace === undefined ? [] : reference.address.scope } },
    },
  };
}

it('keeps the Service Overview and checks YAML changes without an OpenAPI schema', async () => {
  const host = nativeRecord('k8s:/services', { spec: { type: 'ClusterIP', ports: [{ port: 8080 }] } });
  const exact = following(host);
  const schema = vi.mocked(runtime.resolveResourceSchema);
  schema.mockResolvedValue({
    type: exact.target.type, target: { representation: host.record.representation }, observation: 'absent', status: 'absent',
  });
  const location = at('service');
  const page = render(<Page location={location} selected="overview" />);
  expect(screen.getByRole('region', { name: 'Overview' })).toBeVisible();
  expect(schema).not.toHaveBeenCalled();

  page.rerender(<Page location={location} />);
  await settleEditorMount();
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Service YAML · cart-api' });
  expect(yaml.value).toContain('apiVersion: v1\nkind: Service\n');
  expect(yaml).not.toHaveAttribute('readonly');
  await waitFor(() => expect(screen.getByRole('status', { name: 'Service editor feedback' })).toHaveTextContent('Schema assistance unavailable'));
  fireEvent.change(yaml, { target: { value: yaml.value.replace('port: 8080', 'port: 8081') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(screen.getByRole('status', { name: 'Service editor feedback' })).toHaveTextContent(/local checks passed.*nothing was sent/i);
});

it('checks a cluster-scoped Node draft without a namespace', async () => {
  const host = nativeRecord('k8s:/nodes', { spec: { unschedulable: false } }, { name: 'worker-1' });
  following(host);
  await mountEditor(<Page location={{ ...context, route: { connection, page: 'node', params: { name: 'worker-1' } } }} />);
  expect(vi.mocked(runtime.useResolvedResourceTarget)).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'k8s:/nodes', scope: [{ dimension: 'name', match: 'oneOf', values: ['worker-1'] }],
  }));
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Node YAML · worker-1' });
  expect(yaml.value).toContain('apiVersion: v1\nkind: Node\n');
  expect(yaml.value).not.toContain('namespace:');
  const changed = yaml.value.replace('unschedulable: false', 'unschedulable: true');
  fireEvent.change(yaml, { target: { value: changed } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(screen.getByRole('status', { name: 'Node editor feedback' })).toHaveTextContent('Local checks passed');
  fireEvent.change(yaml, { target: { value: changed.replace('metadata:\n', 'metadata:\n  namespace: checkout\n') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check locally' }));
  expect(screen.getByRole('status', { name: 'Node editor feedback' })).toHaveTextContent(/check failed.*keep the node identity/i);
});

it('opens the generic editor from a list-only ServiceAccount name', async () => {
  const host = nativeRecord(serviceAccountDefinition.type, { automountServiceAccountToken: false });
  following(host);
  const list = listDefinition(serviceAccountDefinition, detailTarget);
  const row = serviceAccountDefinition.model.row(host);

  function Browse() {
    const [location, setLocation] = useState<ContextV1>();
    return location === undefined ? (
      <kit.LinkProvider handler={{
        hrefOf: ({ page, params }) => `#/${page}?${new URLSearchParams(params)}`,
        onOpen: ({ page, params }) => setLocation({ ...context, route: { connection, page, params: params ?? {} } }),
      }}>
        {list.columns[0]?.cell?.(row)}
      </kit.LinkProvider>
    ) : <Page location={location} />;
  }

  render(<Browse />);
  fireEvent.click(screen.getByRole('link', { name: 'cart-api' }));
  await settleEditorMount();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'ServiceAccount YAML · cart-api' }).value).toContain('automountServiceAccountToken: false');
  expect(screen.queryByRole('region', { name: 'Overview' })).not.toBeInTheDocument();
});

it('replaces both clean ServiceAccount editor models with a read-only projection when a watch adds a protected annotation', async () => {
  const account = nativeRecord(serviceAccountDefinition.type, { automountServiceAccountToken: false });
  const location = at('serviceaccount');
  following(account);
  const page = await mountEditor(<Page location={location} />);
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'ServiceAccount YAML · cart-api' });
  expect(yaml).not.toHaveAttribute('readonly');
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByRole('textbox', { name: 'ServiceAccount YAML diff · cart-api' })).not.toHaveAttribute('readonly');

  const protectedAccount = nativeRecord(serviceAccountDefinition.type, {
    metadata: { ...route.params, uid: 'native-original', resourceVersion: '18', annotations: { 'example.io/DB_PWD': 'account-password-fixture', 'example.io/owner': 'platform' } },
  });
  protectedAccount.record.sourceRevision = '18';
  following(protectedAccount);
  page.rerender(<Page location={location} />);
  const modified = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'ServiceAccount YAML diff · cart-api' });
  expect(modified).toHaveAttribute('readonly');
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('example.io/DB_PWD: ••••••••');
  expect(screen.getByLabelText('Original YAML')).not.toHaveTextContent('account-password-fixture');
  expect(modified.value).not.toContain('account-password-fixture');
  expect(modified.value).toContain('example.io/owner: platform');
  expect(screen.getByRole('button', { name: 'Check locally' })).toHaveAttribute('aria-disabled', 'true');

  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  expect(yaml).toHaveAttribute('readonly');
  expect(yaml.value).toBe(modified.value);
  following(protectedAccount, { readable: false });
  page.rerender(<Page location={location} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

const secretModel = 'kubernetes.model.v1/v1';

it.each([
  ['a live receipt', true],
  ['a finished snapshot', false],
] as const)('opens only the masked Secret model from %s, never from retained rows', async (_boundary, live) => {
  const host = nativeRecord('k8s:/secrets', {
    apiVersion: 'v1', kind: 'Secret', type: 'Opaque', data: { password: { size: 12 } },
    metadata: { ...route.params, annotations: { 'example.io/DB_PWD': 'protected-annotation-fixture', 'example.io/owner': 'platform' } },
  });
  const projected: runtime.HostRecord = {
    ...host, record: {
      ...host.record, representation: { id: secretModel, revision: secretModel },
      coverage: { kind: 'partial', paths: ['/data', '/stringData'], reason: 'Secret values are not sent.' },
    },
  };
  const location = { ...at('secret'), reviewResourceChange: vi.fn<NonNullable<ContextV1['reviewResourceChange']>>() };
  following(projected, { modelRepresentation: secretModel, live, apply: true });
  const page = await mountEditor(<Page location={location} />);
  expect(vi.mocked(runtime.useResolvedResourceTarget)).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'k8s:/secrets', representation: secretModel, enabled: true,
  }));
  expect(vi.mocked(runtime.useResources)).toHaveBeenLastCalledWith(expect.objectContaining({
    request: expect.objectContaining({ request: expect.objectContaining({ target: expect.objectContaining({ representation: secretModel }) }) }),
  }));
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Secret YAML · cart-api' });
  expect(yaml).toHaveAttribute('readonly');
  expect(yaml.value).toContain('data:\n  password:\n    size: 12');
  expect(screen.getByRole('status', { name: 'Secret editor feedback' })).toHaveTextContent('Secret values are not sent.');
  expect(screen.getByRole('button', { name: 'Check locally' })).toHaveAttribute('aria-disabled', 'true');
  expect(screen.queryByRole('button', { name: 'Preview on cluster' })).not.toBeInTheDocument();
  expect(vi.mocked(runtime.resolveResourceSchema)).not.toHaveBeenCalled();
  expect(yaml.value).toContain('example.io/owner: platform');
  expect(yaml.value).not.toContain('protected-annotation-fixture');
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  const modified = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Secret YAML diff · cart-api' });
  expect(modified).toHaveAttribute('readonly');
  expect(modified.value).toBe(yaml.value);
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('example.io/owner: platform');
  expect(screen.getByLabelText('Original YAML')).not.toHaveTextContent('protected-annotation-fixture');

  following(projected, { modelRepresentation: secretModel, readable: false });
  page.rerender(<Page location={location} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

  following(host);
  page.rerender(<Page location={location} />);
  expect(vi.mocked(runtime.useResolvedResourceTarget)).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'k8s:/secrets', enabled: false }));
  expect(vi.mocked(runtime.useResources)).toHaveBeenLastCalledWith(expect.objectContaining({ request: undefined }));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it.each(['partial provider coverage', 'a protected annotation'] as const)('keeps a draft private when the current resource shows %s', async (projection) => {
  const host = nativeRecord('k8s:/services', { spec: { type: 'ClusterIP' } });
  const location = at('service');
  following(host);
  const page = await mountEditor(<Page location={location} />);
  const label = 'Service YAML · cart-api';
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: label });
  fireEvent.change(yaml, { target: { value: `${yaml.value}# local draft\n` } });

  const updated = projection === 'partial provider coverage' ? {
    ...host, record: {
      ...host.record,
      body: runtime.jsonToValue({ metadata: route.params }),
      coverage: { kind: 'partial', paths: ['/spec'] },
    },
  } : nativeRecord('k8s:/services', {
    metadata: { ...route.params, uid: 'native-original', resourceVersion: '17', annotations: { 'example.io/DB_PWD': 'protected-watch-fixture' } },
  });
  following(updated);
  page.rerender(<Page location={location} />);
  expect(screen.getByText('Local draft unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: label })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');

  following(host, { readable: false });
  page.rerender(<Page location={location} />);
  expect(screen.queryByRole('textbox', { name: label })).not.toBeInTheDocument();

  following(host);
  page.rerender(<Page location={location} />);
  await settleEditorMount();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: label }).value).toContain('# local draft');
});
