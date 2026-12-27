import * as kit from '@omniviewdev/kit';
import type { ContextV1, PageV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Activity, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { Parser } from 'yaml';

import { kindPages, WORKLOADS } from '../..';
import { podPage } from '../../../pod';
import { podDetail } from '../../../pod/data/object';
import * as data from '../../../pod/data/usePod';
import { hostRecord } from '../../testing';

const kitSupport = vi.hoisted(() => ({ editors: true, presentation: true }));
const hostSupport = vi.hoisted(() => ({ lane: true, runAction: vi.fn() }));

vi.mock('@omniviewdev/runtime/ui/v2', async (importOriginal) => ({
  ...await importOriginal<typeof runtime>(),
  extensionRootOf: vi.fn(),
  useBinding: vi.fn(),
  useConnectionReadiness: vi.fn(),
  useConnectionMetadata: vi.fn(),
  useConnections: vi.fn(),
  useResolvedResourceTarget: vi.fn(),
  useResourceTypes: vi.fn(),
  // A host older than the run lane has an entry without the name.
  get runAction() { return hostSupport.lane ? hostSupport.runAction : undefined; },
}));
vi.mock('../../../pod/data/usePod', () => ({ usePod: vi.fn() }));

type Changed = (value: string, change: { readonly history: boolean }) => void;

function SourceSurface({ uri, accessibleLabel, value, onChange, readOnly, schema, autoFocus, presentation, ...rest }: kit.CodeEditorProps & { readonly undoRestarts?: boolean }) {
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
  const fold = presentation?.value === value ? presentation.initialFolds?.[0] : undefined;
  const lines = marks?.length || fold ? value.split('\n') : undefined;
  return (
    <>
      <textarea
        ref={input}
        aria-label={accessibleLabel}
        value={value}
        readOnly={readOnly}
        data-ov-editor-input=""
        data-undo-restarts={rest.undoRestarts}
        data-document={uri}
        data-schema={schema?.$id}
        data-folded={fold && lines?.slice(fold.startLineNumber, fold.endLineNumber).join('\n')}
        onChange={(event) => {
          const next = event.currentTarget.value;
          model.current = { uri, value: next, undo: model.current.value };
          (onChange as Changed | undefined)?.(next, { history: false });
        }}
        onKeyDown={(event) => {
          const undo = model.current.undo;
          if (event.key !== 'z' || !event.ctrlKey || undo === undefined || readOnly) return;
          event.preventDefault();
          model.current = { uri, value: undo };
          (onChange as Changed | undefined)?.(undo, { history: true });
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
  DiffEditor: ({ uri, accessibleLabel, original, modified, onChange }: {
    uri: string; accessibleLabel: string; original: string; modified: string; onChange?: (value: string) => void;
  }) => (
    <>
      <pre aria-label="Original YAML">{original}</pre>
      <textarea aria-label={accessibleLabel} data-document={uri} value={modified} readOnly={onChange === undefined} onChange={(event) => onChange?.(event.currentTarget.value)} />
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
    deleted: false, unfollowed: false, live: true, refreshing: false, connect: settle, retry: settle, refresh: settle,
    ...overrides,
  });
}

function admittedSchema(id = 'pod-schema', host = initial): runtime.SchemaAnswer {
  return {
    type: host.record.reference.address.type, target: { representation: host.record.representation }, observation: id, status: 'available',
    document: { documentId: id, schema: { $id: id, type: 'object' } },
  };
}

// The runtime's `useBinding`, as the editor meets it: the host tells every reader what the test says (`tellSchema`), and a binding is held for as long as a reader of it is mounted, which is as long as the host would read it.
type SchemaTold = runtime.BindingResult<runtime.SchemaAnswer | undefined>;

const schemaReaders = new Set<() => void>();
const schemaHeld = new Map<string, number>();
const schemaRefresh = vi.fn(async () => undefined);
let schemaTold: SchemaTold;

function schemaAnswer(data: runtime.SchemaAnswer | undefined, phase: runtime.DataPhase = 'ready', error?: runtime.DataState['error']): SchemaTold {
  const ready = phase === 'ready';
  return {
    data,
    state: { phase, freshness: ready ? 'live' : 'stale', coverage: ready ? 'complete' : 'unknown', source: { owner: 'catalog', key: 'audience:digest' }, ...(error === undefined ? {} : { error }) },
    refresh: schemaRefresh,
  };
}

function tellSchema(next: SchemaTold) {
  schemaTold = next;
  act(() => { for (const reader of schemaReaders) reader(); });
}

const listenToSchema = (reader: () => void) => {
  schemaReaders.add(reader);
  return () => { schemaReaders.delete(reader); };
};

// What the host tells of the object binding of the page (`following`): the record, in the state the test says, on the delivery the test is at.
let objectTold: runtime.BindingResult<readonly runtime.HostRecord[]> | undefined;
let objectDelivery = 0;
const namesObject = (binding: runtime.Binding | undefined) => binding?.source === 'resources' && binding.scope?.some((constraint) => constraint.dimension === 'name') === true;

function useScriptedBinding(binding: runtime.Binding | undefined): SchemaTold | runtime.BindingResult<readonly runtime.HostRecord[]> {
  const key = binding === undefined ? undefined : JSON.stringify(binding);
  const told = useSyncExternalStore(listenToSchema, () => schemaTold);
  // The object binding is no schema: it is not one of the bindings that a test counts as held.
  const schema = binding?.source === 'schema' ? key : undefined;
  useEffect(() => {
    if (schema === undefined) return undefined;
    schemaHeld.set(schema, (schemaHeld.get(schema) ?? 0) + 1);
    return () => { schemaHeld.set(schema, (schemaHeld.get(schema) ?? 1) - 1); };
  }, [schema]);
  if (namesObject(binding) && objectTold !== undefined) return objectTold;
  // A binding that names nothing reads nothing.
  return key === undefined ? schemaAnswer(undefined, 'idle') : told;
}

/** The schema bindings that any reader has passed to the runtime, each once: what the editor asked for. */
function asked(): runtime.SchemaBinding[] {
  const bindings = vi.mocked(runtime.useBinding).mock.calls.flatMap(([binding]) => binding?.source === 'schema' ? [binding] : []);
  return bindings.filter((binding, index) => bindings.findIndex((other) => JSON.stringify(other) === JSON.stringify(binding)) === index);
}

/** The schema bindings held now: what the host is reading for the editors that are mounted. */
function holding(): runtime.SchemaBinding[] {
  return [...schemaHeld].filter(([, count]) => count > 0).map(([key]) => JSON.parse(key) as runtime.SchemaBinding);
}

const podSchemaBinding: runtime.SchemaBinding = { source: 'schema', plugin: 'kubernetes', connection, type: 'k8s:/pods' };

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
      ) : panel?.kind === 'custom' ? panel.content : panel?.kind === 'overview' ? (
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
  // Let the actual editor import finish before querying the editor.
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
  schemaHeld.clear();
  schemaRefresh.mockClear();
  schemaTold = schemaAnswer(admittedSchema());
  objectTold = undefined;
  hostSupport.lane = true;
  hostSupport.runAction.mockReset().mockResolvedValue({ status: 'ok', value: { kind: 'null' } });
  vi.mocked(runtime.useBinding).mockReset().mockImplementation(useScriptedBinding as never);
  present(initial);
});

it('cancels speculative loading on departure and warms a readable visit without opening a document or asking for schema', async () => {
  const idle = vi.fn<(callback: IdleRequestCallback) => number>().mockReturnValue(7);
  const cancel = vi.fn();
  const preload = vi.fn(async () => undefined);
  vi.stubGlobal('requestIdleCallback', idle);
  vi.stubGlobal('cancelIdleCallback', cancel);
  Object.assign(PresentingSourceSurface, { preload });
  try {
    const first = render(<Page selected="overview" />);
    expect(preload).not.toHaveBeenCalled();
    first.unmount();
    expect(cancel).toHaveBeenCalledWith(7);
    const visit = render(<Page selected="overview" />);
    idle.mock.calls.at(-1)?.[0]({ didTimeout: false, timeRemaining: () => 20 });
    await vi.dynamicImportSettled();
    expect(preload).toHaveBeenCalledOnce();
    expect(asked()).toEqual([]);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    visit.rerender(<Page />);
    expect(source()).toBeVisible();
    expect(screen.queryByText('Loading editor')).not.toBeInTheDocument();
    await settleEditorMount();
  } finally {
    cleanup();
    Reflect.deleteProperty(PresentingSourceSurface, 'preload');
    vi.unstubAllGlobals();
  }
});

it('folds printed fields without a parse but validates the entire restored draft before hiding any lines', async () => {
  present(record('busybox:1', '17', 'pod-1', [{ manager: 'apply' }]));
  const parse = vi.spyOn(Parser.prototype, 'parse');
  try {
    const visit = await mountEditor(<Page />);
    expect(source()).toHaveAttribute('data-folded', '    - manager: apply');
    expect(parse).not.toHaveBeenCalled();

    const duplicate = source().value.replace('spec:', '  managedFields:\n    - manager: duplicate\nspec:');
    fireEvent.change(source(), { target: { value: duplicate } });
    expect(source()).not.toHaveAttribute('data-folded');
    visit.rerender(<Page selected="overview" />);
    visit.rerender(<Page />);
    expect(source()).not.toHaveAttribute('data-folded');
    expect(parse).toHaveBeenCalledWith(duplicate);

    const edited = 'metadata:\n  "managedFields":\n  - manager: local\n  name: cart-api\n';
    fireEvent.change(source(), { target: { value: edited } });
    visit.rerender(<Page selected="overview" />);
    visit.rerender(<Page />);
    expect(source()).toHaveAttribute('data-folded', '  - manager: local');
  } finally {
    parse.mockRestore();
  }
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
  expect(asked()).toEqual([]);
});

it('opens YAML only inside Editor; checking and editing the normal diff stay local across section switches', async () => {
  const page = render(<Page selected="overview" />);
  expect(asked()).toEqual([]);
  page.rerender(<Page />);
  await settleEditorMount();
  await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'pod-schema'));
  expect(asked()).toEqual([podSchemaBinding]);
  const live = screen.getByRole('img', { name: 'Live source' });
  expect(live).toHaveTextContent(/^Live$/);
  expect(live).not.toHaveAccessibleDescription();
  const saved = source().value;
  expect(saved).toContain('apiVersion: v1\nkind: Pod\n');
  fireEvent.change(source(), { target: { value: saved.replace('cart-api', 'other-name') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check' }));
  expect(screen.getByRole('img', { name: /local draft.*check failed/i })).toHaveAccessibleDescription(/keep the pod identity/i);
  expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/check failed.*keep the pod identity/i);
  fireEvent.change(source(), { target: { value: saved.replace('busybox:1', 'busybox:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Check' }));
  expect(screen.getByRole('img', { name: /local draft.*local checks passed/i })).toHaveAccessibleDescription(/nothing was sent/i);
  expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/local checks passed/i);
  expect(hostSupport.runAction).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  const review = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' });
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('busybox:1');
  fireEvent.change(review, { target: { value: review.value.replace('busybox:2', 'busybox:3') } });
  expect(screen.queryByRole('img', { name: /local checks passed/i })).not.toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Local draft' })).toHaveAccessibleDescription(/closing this tab.*discards the draft/i);
  expect(holding()).toEqual([podSchemaBinding]);
  page.rerender(<Page selected="overview" />);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  expect(holding()).toEqual([]);
  page.rerender(<Page />);
  await settleEditorMount();
  expect(source().value).toContain('busybox:3');
});

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
/** A Pod that the person may `get` and not `list`: read by its name, with no witness, and not followed. */
const unfollowed = (refresh: () => Promise<void> = settle) => {
  vi.mocked(runtime.extensionRootOf).mockReturnValue(undefined);
  present(initial, { unfollowed: true, live: false, refresh });
};
const editImage = (image = 'busybox:2') => fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', image) } });
const feedback = () => screen.getByRole('status', { name: 'Pod editor feedback' });
const sent = () => hostSupport.runAction.mock.calls.map(([options]: [runtime.RunActionOptions]) => options.request);

it('saves the whole edited object to the record on screen, at the revision it was read, and drops the draft', async () => {
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(sent()).toStrictEqual([{
    route: { connection },
    action: 'omniview/resource.apply.v1',
    reference: initial.record.reference,
    input: runtime.jsonToValue({
      object: {
        apiVersion: 'v1', kind: 'Pod',
        metadata: { name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '17' },
        spec: { containers: [{ name: 'app', image: 'busybox:2' }] },
      },
      expectedRevision: '17',
    }),
  }]);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
  expect(feedback()).toHaveTextContent('Saved');
});

it.each<[string, runtime.ActionOutcome, RegExp]>([
  ['a refusal', { status: 'denied' }, /not approved/i],
  ['a cancellation', { status: 'cancelled' }, /save cancelled/i],
  ['a conflict', { status: 'error', code: 'CONFLICT', message: 'The resource changed.' }, /Changed by someone else\. Not saved\./i],
  ['the host refusing the change', { status: 'error', code: 'INVALID_REQUEST', message: 'The edit changes a field the server owns: /metadata/uid.' }, /the server owns: \/metadata\/uid/i],
  ['a class of a refusal whose sentence says that nobody knows', { status: 'error', code: 'RESOURCE_LIMIT', message: 'It is not known whether this was done. Check before you try again.' }, /save not confirmed/i],
])('keeps the draft after %s and says so', async (_name, outcome, said) => {
  vi.mocked(runtime.runAction).mockResolvedValue(outcome);
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(feedback()).toHaveTextContent(said);
  expect(source().value).toContain('busybox:2');
  expect(source()).not.toHaveAttribute('readonly');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('says the person may not update this when nobody was asked because permission was refused', async () => {
  vi.mocked(runtime.runAction).mockResolvedValue({ status: 'denied', code: 'FORBIDDEN' } as unknown as runtime.ActionOutcome);
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(feedback()).toHaveTextContent('You may not update this');
  expect(feedback()).not.toHaveTextContent(/approved|declined/iu);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('sends one apply while it waits, through repeated presses and a section switch, and holds the draft still', async () => {
  const { promise, resolve } = Promise.withResolvers<runtime.ActionOutcome>();
  hostSupport.runAction.mockReturnValue(promise);
  const page = await mountEditor(<Page />);
  editImage();
  act(() => { save(); save(); });
  save();
  expect(source()).toHaveAttribute('readonly');
  page.rerender(<Page selected="overview" />);
  page.rerender(<Page />);
  await settleEditorMount();
  save();
  expect(source()).toHaveAttribute('readonly');
  expect(sent()).toHaveLength(1);
  await act(async () => { resolve({ status: 'denied' }); });
  expect(source().value).toContain('busybox:2');
  await act(async () => { save(); });
  expect(sent()).toHaveLength(2);
});

it('does not save a draft into a record it was not made of', async () => {
  const otherHost = record();
  const other: runtime.HostRecord = {
    ...otherHost,
    record: {
      ...otherHost.record,
      reference: { ...otherHost.record.reference, address: { ...otherHost.record.reference.address, id: 'orders' }, incarnation: 'pod-9' },
      body: { metadata: { name: 'orders', namespace: 'checkout', uid: 'pod-9', resourceVersion: '17' }, spec: { containers: [{ name: 'app', image: 'busybox:1' }] } },
    },
  };
  const elsewhere: ContextV1 = { plugin: 'kubernetes', route: { ...route, params: { namespace: 'checkout', name: 'orders' } } };
  const page = await mountEditor(<Page />);
  editImage('from-cart:1');

  present(record('replaced:1', '18', 'pod-2'));
  page.rerender(<Page />);
  save();
  expect(sent()).toEqual([]);

  present(other);
  page.rerender(<Page location={elsewhere} />);
  await settleEditorMount();
  const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML · orders' });
  expect(editor().value).not.toContain('from-cart:1');
  save();
  expect(sent()).toEqual([]);
  fireEvent.change(editor(), { target: { value: editor().value.replace('busybox:1', 'from-orders:1') } });
  await act(async () => { save(); });
  expect(sent().map((request) => request.reference)).toEqual([other.record.reference]);
  expect(JSON.stringify(sent()[0].input)).not.toContain('from-cart:1');

  present(initial);
  page.rerender(<Page />);
  await settleEditorMount();
  save();
  expect(sent()).toHaveLength(1);
  expect(source().value).not.toContain('from-orders:1');
});

it('sends an edit of what the server owns as it was typed, for the host to refuse', async () => {
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('uid: pod-1', 'uid: forged') } });
  await act(async () => { save(); });
  expect(JSON.stringify(sent()[0].input)).toContain('"forged"');
  expect(sent()[0].reference).toEqual(initial.record.reference);
});

it.each<[string, (text: string) => string, RegExp]>([
  ['a syntax error', (text) => `${text}  broken: [`, /invalid yaml at line \d+/i],
  ['an alias', (text) => text.replace('name: app', 'name: &n app\n      other: *n'), /aliases are not supported/i],
  ['a custom tag', (text) => text.replace('name: app', 'name: !secret app'), /invalid yaml at line \d+/i],
  ['another object’s name', (text) => text.replace('name: cart-api', 'name: orders'), /keep the pod identity/i],
  ['only a comment', (text) => `# note\n${text}`, /no pod fields changed/i],
])('sends nothing for %s', async (_name, change, said) => {
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: change(source().value) } });
  save();
  expect(sent()).toEqual([]);
  expect(feedback()).toHaveTextContent(said);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('prints why a local check failed, until the text is edited', async () => {
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: `${source().value}  broken: [` } });
  fireEvent.click(screen.getByRole('button', { name: 'Check' }));
  expect(printed('Check failed')).toHaveTextContent(/invalid yaml at line \d+/i);
  expect(printed('Check failed')).toBeVisible();
  editImage();
  expect(screen.queryByText('Check failed', { selector: 'strong' })).toBeNull();
});

it('says a host without the run lane is too old, and keeps the draft', async () => {
  hostSupport.lane = false;
  await mountEditor(<Page />);
  editImage();
  save();
  expect(feedback()).toHaveTextContent('Saving needs a newer Omniview');
  expect(source().value).toContain('busybox:2');
  expect(hostSupport.runAction).not.toHaveBeenCalled();
});

/** The outcome as a person reads it: the notice's own text, not the live region and not a tip. */
const printed = (label: string) => {
  // A refusal is the reason alone, with no title: then the line that says it is found by those words.
  const line = (screen.queryByText(label, { selector: 'strong' })?.parentElement ?? screen.getByText(label, { selector: '[data-ov-part="message"]' }))!;
  // The whole text of a long one is behind More.
  const more = within(line.closest<HTMLElement>('[data-ov-part="notice"]')!).queryByRole('button', { name: 'More' });
  if (more?.getAttribute('aria-expanded') === 'false') fireEvent.click(more);
  return line;
};

/** `record`, with members the person did not edit changed as a cluster changes them. */
function statused(resourceVersion: string, phase: string, image = 'busybox:1'): runtime.HostRecord {
  const host = record(image, resourceVersion);
  return { ...host, record: { ...host.record, body: { ...(host.record.body as object), status: { phase } } } };
}

/** A host call that is never answered, and the signal it was given. */
function unansweredSave() {
  const { promise, resolve } = Promise.withResolvers<runtime.ActionOutcome>();
  hostSupport.runAction.mockReturnValue(promise);
  return { resolve, signal: () => (hostSupport.runAction.mock.calls[0][0] as runtime.RunActionOptions).signal };
}

const NOT_CONFIRMED = 'The change may have been saved. Check the live object before saving again.';

it.each<[string, () => void, string, string]>([
  ['a refusal', () => hostSupport.runAction.mockResolvedValue({ status: 'denied' }), 'Not approved',
    'Nothing was saved. The change was declined, or Omniview or the cluster did not allow it. After a decline, wait 30 seconds before saving again.'],
  ...['TIMEOUT', 'UNAVAILABLE', 'PROVIDER_ERROR', 'INTERNAL', 'RESET_REQUIRED', 'SOMETHING_NEW'].map((code): [string, () => void, string, string] => [
    `an error of class ${code}`, () => hostSupport.runAction.mockResolvedValue({ status: 'error', code, message: 'Trouble.' }), 'Save not confirmed', NOT_CONFIRMED,
  ]),
  ['a rejected call', () => hostSupport.runAction.mockRejectedValue(new Error('private transport text')), 'Save not confirmed', NOT_CONFIRMED],
  ['an outcome of an unknown status', () => hostSupport.runAction.mockResolvedValue({ status: 'later' }), 'Save not confirmed', NOT_CONFIRMED],
  ['no outcome at all', () => hostSupport.runAction.mockResolvedValue(null), 'Save not confirmed', NOT_CONFIRMED],
  ['an invalid request', () => hostSupport.runAction.mockResolvedValue({ status: 'error', code: 'INVALID_REQUEST', message: 'The edit is not valid.' }), 'The edit is not valid.', 'The edit is not valid.'],
  ['nobody to ask', () => hostSupport.runAction.mockResolvedValue({ status: 'error', code: 'CONFIRMATION_UNAVAILABLE', message: 'The question could not be shown.' }), 'The question could not be shown.', 'The question could not be shown.'],
  ['an unsupported host', () => hostSupport.runAction.mockResolvedValue({ status: 'error', code: 'UNSUPPORTED', message: 'This confirmation window cannot show what an apply changes.' }),
    'Saving is not available here', 'This confirmation window cannot show what an apply changes.'],
])('prints what came of %s, keeps the draft and can save again', async (_name, answer, label, detail) => {
  answer();
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(printed(label)).toHaveTextContent(detail);
  expect(printed(label)).toBeVisible();
  expect(document.body).not.toHaveTextContent('private transport text');
  expect(source().value).toContain('busybox:2');
  expect(source()).not.toHaveAttribute('readonly');
  await act(async () => { save(); });
  expect(sent()).toHaveLength(2);
});

it.each<[string, runtime.ActionOutcome, () => void, string, string]>([
  // The host keeps its question while the object changes, so a `denied` that it does not mark is a no: the wait it starts is said.
  ['a decline after the object changed under the question', { status: 'denied' }, () => { vi.mocked(runtime.extensionRootOf).mockReturnValue(undefined); },
    'Not approved', 'Nothing was saved. The change was declined, or Omniview or the cluster did not allow it. After a decline, wait 30 seconds before saving again.'],
  ['a question the host took back', { status: 'denied', withdrawn: true } as runtime.ActionOutcome, () => undefined,
    'Not saved', 'The page changed before the change was sent, so nothing was saved. Your draft is kept.'],
])('says what came of %s', async (_name, outcome, meanwhile, label, detail) => {
  const call = unansweredSave();
  await mountEditor(<Page />);
  editImage();
  save();
  meanwhile();
  await act(async () => { call.resolve(outcome); });
  expect(printed(label)).toHaveTextContent(detail);
  expect(source().value).toContain('busybox:2');
});

it('lets a person cancel a save the host never answers, and does not count a later answer', async () => {
  const call = unansweredSave();
  await mountEditor(<Page />);
  editImage();
  save();
  expect(command('Save')).toHaveAttribute('aria-busy', 'true');
  expect(call.signal()?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel save' }));
  expect(call.signal()?.aborted).toBe(true);
  expect(printed('Save not confirmed')).toHaveTextContent(NOT_CONFIRMED);
  expect(source()).not.toHaveAttribute('readonly');
  await act(async () => { call.resolve({ status: 'ok', value: { kind: 'null' } }); });
  expect(source().value).toContain('busybox:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('leaves a question to the host when the tab is hidden, and says what the host answers', async () => {
  const call = unansweredSave();
  // The host keeps a tab that was left in an `Activity`: its state stays, and its effects are cleaned up.
  const shown = (mode: 'visible' | 'hidden') => <Activity mode={mode}><Page /></Activity>;
  const page = await mountEditor(shown('visible'));
  editImage();
  save();
  page.rerender(shown('hidden'));
  expect(call.signal()?.aborted).toBe(false);
  await act(async () => { call.resolve({ status: 'denied', withdrawn: true } as runtime.ActionOutcome); });
  page.rerender(shown('visible'));
  await settleEditorMount();
  expect(printed('Not saved')).toHaveTextContent('The page changed before the change was sent, so nothing was saved. Your draft is kept.');
  expect(document.body).not.toHaveTextContent(/may have been saved/);
  expect(source().value).toContain('busybox:2');
});

it('keeps one document while its object changes, so that focus, caret and scroll stay where they are', async () => {
  const page = await mountEditor(<Page />);
  const opened = source().dataset.document;
  for (const revision of ['18', '19']) {
    present(statused(revision, `Running-${revision}`));
    page.rerender(<Page />);
    expect(source().value).toContain(`phase: Running-${revision}`);
    expect(source().dataset.document).toBe(opened);
  }

  present(record('replaced:1', '20', 'pod-2'));
  page.rerender(<Page />);
  expect(source().dataset.document).not.toBe(opened);
});

it('saves a draft of the same object after its connection was opened again', async () => {
  const page = await mountEditor(<Page />);
  editImage();
  // Each start of a connection gives its objects a new authority. The UID stays: a cluster gives no other object the same.
  const { reference } = initial.record;
  const again = { ...initial, record: { ...initial.record, reference: { ...reference, address: { ...reference.address, authority: 'local:started-again' } } } };
  present(again, { currentTarget: { ...target, target: { ...target.target, authority: 'local:started-again' } } });
  page.rerender(<Page />);
  await act(async () => { save(); });
  expect(screen.queryByRole('img', { name: /pod replaced/i })).toBeNull();
  expect(sent()).toHaveLength(1);
  expect(sent()[0].reference).toEqual(again.record.reference);
});

it('keeps the call while only the section changes', async () => {
  const call = unansweredSave();
  const page = await mountEditor(<Page />);
  editImage();
  save();
  page.rerender(<Page selected="overview" />);
  expect(call.signal()?.aborted).toBe(false);
});

it.each<[string, runtime.ActionOutcome | undefined]>([
  ['pending', undefined],
  ['saved', { status: 'ok', value: { kind: 'null' } }],
])('gives a Pod made again under the same name nothing of a %s save', async (_name, outcome) => {
  const call = unansweredSave();
  const page = await mountEditor(<Page />);
  editImage();
  save();
  if (outcome !== undefined) await act(async () => { call.resolve(outcome); });
  present(record('replaced:1', '30', 'pod-2'));
  page.rerender(<Page />);
  expect(screen.queryByText('Saving', { selector: 'strong' })).not.toBeInTheDocument();
  expect(screen.queryByText('Saved', { selector: 'strong' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Cancel save' })).not.toBeInTheDocument();
  if (outcome === undefined) expect(call.signal()?.aborted).toBe(true);
});

it('sends nothing when the record on screen is withdrawn before React hears', async () => {
  await mountEditor(<Page />);
  editImage();
  vi.mocked(runtime.extensionRootOf).mockReturnValue(undefined);
  save();
  expect(sent()).toEqual([]);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('saves a draft over changes it did not touch, reverting none of them', async () => {
  const page = await mountEditor(<Page />);
  editImage();
  present(statused('18', 'Running'));
  page.rerender(<Page />);
  await act(async () => { save(); });
  expect(sent()[0].input).toStrictEqual(runtime.jsonToValue({
    object: {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '18' },
      spec: { containers: [{ name: 'app', image: 'busybox:2' }] },
      status: { phase: 'Running' },
    },
    expectedRevision: '18',
  }));
});

it('does not send over a field that changed underneath, and names it', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  save();
  expect(sent()).toEqual([]);
  expect(printed('Changed underneath')).toHaveTextContent('/spec/containers');
  expect(printed('Changed underneath')).not.toHaveTextContent(/local:2|remote:2/);
  expect(source().value).toContain('local:2');
  expect(source()).not.toHaveAttribute('readonly');
});

/** The Pod with one label, `tier`: a second field a person and the cluster can both change. */
function labelled(resourceVersion: string, image: string, tier: string): runtime.HostRecord {
  const host = record(image, resourceVersion);
  const body = host.record.body as { metadata: object };
  return { ...host, record: { ...host.record, body: { ...body, metadata: { ...body.metadata, labels: { tier } } } } };
}

const keepMine = (path: string) => fireEvent.click(screen.getByRole('button', { name: `Keep my value: ${path}` }));

it('finds its own write already there after a save that was not confirmed, and offers the stored object', async () => {
  hostSupport.runAction.mockRejectedValueOnce(new Error('gone'));
  const page = await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  present(record('busybox:2', '18'));
  page.rerender(<Page />);
  save();
  expect(sent()).toHaveLength(1);
  expect(printed('The live object already has your changes')).toHaveTextContent('Nothing was sent.');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  fireEvent.click(screen.getByRole('button', { name: 'Show stored object' }));
  expect(source().value).toContain('resourceVersion: "18"');
  expect(source()).not.toHaveAttribute('readonly');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it('sends only what the live object does not have yet', async () => {
  present(labelled('17', 'busybox:1', 'web'));
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'busybox:2').replace('tier: web', 'tier: mine') } });
  present(labelled('18', 'busybox:2', 'web'));
  page.rerender(<Page />);
  await act(async () => { save(); });
  expect(sent()[0].input).toStrictEqual(runtime.jsonToValue({
    object: {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '18', labels: { tier: 'mine' } },
      spec: { containers: [{ name: 'app', image: 'busybox:2' }] },
    },
    expectedRevision: '18',
  }));
});

it('saves a kept value over the one it was shown, and leaves the typed text alone', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  const typed = source().value;
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  save();
  expect(printed('Changed underneath')).toHaveTextContent(/Open Changes.*Keep my value/);
  keepMine('/spec/containers');
  expect(sent()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  expect(source().value).toBe(typed);
  fireEvent.change(source(), { target: { value: `# mine\n${typed}` } });
  await act(async () => { save(); });
  expect(sent()[0].input).toStrictEqual(runtime.jsonToValue({
    object: {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '18' },
      spec: { containers: [{ name: 'app', image: 'local:2' }] },
    },
    expectedRevision: '18',
  }));
});

it('opens the comparison with the latest when a person keeps their value, so that the other one is seen', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  const typed = source().value;
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  save();
  keepMine('/spec/containers');
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:2');
  expect(screen.getByRole('textbox', { name: 'Latest Pod YAML comparison · cart-api' })).toHaveValue(typed);
});

it('asks again when a kept field changes once more', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  save();
  keepMine('/spec/containers');
  present(record('remote:3', '19'));
  page.rerender(<Page />);
  save();
  expect(sent()).toEqual([]);
  expect(printed('Changed underneath')).toHaveTextContent('/spec/containers');
  keepMine('/spec/containers');
  await act(async () => { save(); });
  expect(sent()[0].input).toMatchObject({ value: { expectedRevision: { value: '19' } } });
});

it('keeps each named field on its own', async () => {
  present(labelled('17', 'busybox:1', 'web'));
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2').replace('tier: web', 'tier: mine') } });
  present(labelled('18', 'remote:2', 'theirs'));
  page.rerender(<Page />);
  save();
  keepMine('/spec/containers');
  expect(screen.queryByRole('button', { name: 'Keep my value: /spec/containers' })).not.toBeInTheDocument();
  save();
  expect(sent()).toEqual([]);
  expect(printed('Changed underneath')).toHaveTextContent('/metadata/labels/tier');
  expect(printed('Changed underneath')).not.toHaveTextContent('/spec/containers');
  keepMine('/metadata/labels/tier');
  await act(async () => { save(); });
  expect(JSON.stringify(sent()[0].input)).toContain('"mine"');
  expect(JSON.stringify(sent()[0].input)).toContain('"local:2"');
});

it('keeps the comments and layout a person typed, through a save over a newer object', async () => {
  const page = await mountEditor(<Page />);
  const typed = `# pinned for the rollout\n${source().value.replace('busybox:1', 'busybox:2')}`;
  fireEvent.change(source(), { target: { value: typed } });
  present(statused('18', 'Running'));
  page.rerender(<Page />);
  // Nothing on screen reprints the draft.
  expect(screen.queryByRole('button', { name: 'Apply my edits to the latest' })).not.toBeInTheDocument();
  hostSupport.runAction.mockResolvedValueOnce({ status: 'denied' });
  await act(async () => { save(); });
  expect(source().value).toBe(typed);
  await act(async () => { save(); });
  expect(screen.getByRole('img', { name: /saved/i })).toHaveAccessibleDescription(/waiting for the stored object/i);
  expect(source().value).toBe(typed);
});

it.each<[string, (text: string) => string, string]>([
  ['an edited UID', (text) => text.replace('uid: pod-1', 'uid: forged'), '/metadata/uid'],
  ['a deleted UID', (text) => text.replace(/^ *uid: pod-1\n/m, ''), '/metadata/uid'],
  ['an added generation', (text) => text.replace('  uid: pod-1', '  uid: pod-1\n  generation: 4'), '/metadata/generation'],
  ['added managed fields', (text) => text.replace('  uid: pod-1', '  uid: pod-1\n  managedFields: []'), '/metadata/managedFields'],
  ['an added creation time', (text) => text.replace('  uid: pod-1', '  uid: pod-1\n  creationTimestamp: "2020-01-01T00:00:00Z"'), '/metadata/creationTimestamp'],
])('does not carry %s onto a newer object', async (_name, change, path) => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: change(source().value) } });
  present(statused('18', 'Running'));
  page.rerender(<Page />);
  save();
  expect(sent()).toEqual([]);
  expect(printed('Not saved')).toHaveTextContent(path);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

/** A Pod whose one spec field is a 64-bit integer no JavaScript number holds. */
function presentPriority(value: string) {
  const stored = record();
  present({ ...stored, record: { ...stored.record, body: { ...(stored.record.body as object), spec: { priority: value } }, bodyKinds: { spec: { priority: 'int64' } } } });
}

it('takes a neighbouring number for a change, however large', async () => {
  presentPriority('9007199254740993');
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('priority: 9007199254740993', 'priority: 9007199254740992.0') } });
  await act(async () => { save(); });
  expect(sent()).toHaveLength(1);
  expect(screen.getByRole('img', { name: /saved/i })).toHaveAccessibleDescription(/waiting for the stored object/i);
  expect(source()).toHaveAttribute('readonly');
});

it.each(['9007199254740993.0', '9223372036854775808'])('sends nothing for the number %s, which cannot be held exactly, and names its path', async (value) => {
  presentPriority('1');
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('priority: 1', `priority: ${value}`) } });
  save();
  expect(sent()).toEqual([]);
  expect(printed('Not saved')).toHaveTextContent('/spec/priority');
});

/** Ctrl+Z in the YAML, and what the editor does of its own after it. */
const undo = () => act(async () => { fireEvent.keyDown(source(), { key: 'z', ctrlKey: true }); });

it('shows what was sent, read-only, until the stored object arrives in a fresh editor', async () => {
  const page = await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(screen.getByRole('img', { name: /saved/i })).toHaveAccessibleDescription(/waiting for the stored object/i);
  expect(source().value).toContain('busybox:2');
  expect(source()).toHaveAttribute('readonly');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
  present(record('busybox:2', '18'));
  page.rerender(<Page />);
  expect(screen.getByRole('img', { name: /saved/i })).toHaveAccessibleDescription(/the pod was saved/i);
  expect(source().value).toContain('resourceVersion: "18"');
  expect(source()).not.toHaveAttribute('readonly');
  await undo();
  expect(source().value).toContain('resourceVersion: "18"');
});

it('lets a person leave the wait when the cluster stored no change', async () => {
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  fireEvent.click(screen.getByRole('button', { name: 'Show stored object' }));
  expect(source().value).toContain('busybox:1');
  expect(source()).not.toHaveAttribute('readonly');
  await undo();
  expect(source().value).toContain('busybox:1');
});

it('does not wait for a new object after a write that changes nothing', async () => {
  const stored = record();
  present({ ...stored, record: { ...stored.record, body: { ...(stored.record.body as object), spec: { priority: 1 } } } });
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('priority: 1', 'priority: 1.0') } });
  await act(async () => { save(); });
  expect(sent()).toHaveLength(1);
  expect(screen.getByRole('img', { name: /saved/i })).toHaveAccessibleDescription(/the pod was saved/i);
  expect(source().value).toMatch(/priority: 1$/m);
  expect(source()).not.toHaveAttribute('readonly');
});

const command = (name: string) => screen.getByRole('button', { name });
const off = (name: string) => command(name).getAttribute('aria-disabled') === 'true';

it('has Check, Changes, Discard and Save as labelled commands of the editor before there is a draft, and saves with Control and S', async () => {
  await mountEditor(<Page />);
  for (const name of ['Check', 'Changes', 'Discard', 'Save']) {
    expect(command(name)).toHaveTextContent(name);
    expect(off(name)).toBe(true);
  }
  editImage();
  expect(['Check', 'Changes', 'Discard', 'Save'].map(off)).toEqual([false, false, false, false]);
  expect(command('Save')).toHaveAttribute('data-ov-tip-shortcut', 'Ctrl+S');
  await act(async () => { fireEvent.keyDown(source(), { key: 's', ctrlKey: true }); });
  expect(sent()).toHaveLength(1);
});

it('goes back to the document the person was in once a save from Changes is stored', async () => {
  const call = unansweredSave();
  await mountEditor(<Page />);
  editImage();
  fireEvent.click(command('Changes'));
  screen.getByRole('textbox', { name: 'Pod YAML diff · cart-api' }).focus();
  save();
  await act(async () => { call.resolve({ status: 'ok', value: { kind: 'null' } }); });
  expect(screen.queryByRole('textbox', { name: 'Pod YAML diff · cart-api' })).not.toBeInTheDocument();
  expect(source()).toBeVisible();
  expect(source()).toHaveFocus();
});

it('shows what changed in the review, from the command, and goes back with it', async () => {
  await mountEditor(<Page />);
  editImage();
  fireEvent.click(command('Changes'));
  expect(screen.getByRole('textbox', { name: 'Pod YAML diff · cart-api' })).toBeVisible();
  fireEvent.click(command('Changes'));
  expect(screen.queryByRole('textbox', { name: 'Pod YAML diff · cart-api' })).not.toBeInTheDocument();
});

it.each([
  ['the stored object arrives after the host answered', false],
  ['the stored object arrives before the host answers', true],
])('stays in its one document through a save when %s, and Undo does not go back past it', async (_name, early) => {
  const call = unansweredSave();
  const page = await mountEditor(<Page />);
  const opened = source().dataset.document;
  editImage();
  save();
  const stored = () => { present(record('busybox:2', '18')); page.rerender(<Page />); };
  if (early) stored();
  await act(async () => { call.resolve({ status: 'ok', value: { kind: 'null' } }); });
  if (!early) stored();
  expect(source().dataset.document).toBe(opened);
  expect(source().value).toContain('resourceVersion: "18"');
  await undo();
  expect(source().value).toContain('resourceVersion: "18"');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it('stays in its one document through a discard, and Undo does not bring the draft back', async () => {
  await mountEditor(<Page />);
  const opened = source().dataset.document;
  editImage();
  fireEvent.click(command('Discard'));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard draft' })).getByRole('button', { name: 'Discard' }));
  expect(source().dataset.document).toBe(opened);
  expect(source().value).toContain('busybox:1');
  await undo();
  expect(source().value).toContain('busybox:1');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it('has the editor begin undo at what is stored, while there is no draft', async () => {
  const call = unansweredSave();
  const page = await mountEditor(<Page />);
  expect(source()).toHaveAttribute('data-undo-restarts', 'true');
  editImage();
  expect(source()).toHaveAttribute('data-undo-restarts', 'false');
  save();
  expect(source()).toHaveAttribute('data-undo-restarts', 'false');
  await act(async () => { call.resolve({ status: 'ok', value: { kind: 'null' } }); });
  present(record('busybox:2', '18'));
  page.rerender(<Page />);
  expect(source()).toHaveAttribute('data-undo-restarts', 'true');
});

it('gives the focus back to the editor after a save is cancelled', async () => {
  unansweredSave();
  await mountEditor(<Page />);
  editImage();
  save();
  const cancel = command('Cancel save');
  cancel.focus();
  fireEvent.click(cancel);
  expect(source()).toHaveFocus();
});

it('says a refused save in one short line, with the whole text behind More', async () => {
  hostSupport.runAction.mockResolvedValue({ status: 'denied' });
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  const line = screen.getByText('Not approved', { selector: 'strong' }).parentElement;
  expect(line).toHaveTextContent('Declined or not allowed. Nothing was saved.');
  expect(line).not.toHaveTextContent('wait 30 seconds');
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  expect(line).toHaveTextContent('After a decline, wait 30 seconds before saving again.');
});

it('says a save in its command and its state, with no sentence on the page', async () => {
  const call = unansweredSave();
  await mountEditor(<Page />);
  editImage();
  save();
  expect(command('Save')).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByText(/waiting for omniview/i, { ignore: '[hidden], [role="status"]' })).not.toBeInTheDocument();
  await act(async () => { call.resolve({ status: 'ok', value: { kind: 'null' } }); });
  expect(screen.getByRole('img', { name: /saved/i })).toHaveTextContent('Saved');
  expect(screen.queryByText(/waiting for the stored object/i, { ignore: '[hidden], [role="status"]' })).not.toBeInTheDocument();
});

it('does not let Undo resurrect a previous live revision or replaced Pod', async () => {
  const page = await mountEditor(<Page />);
  for (const [image, revision, uid] of [['busybox:2', '18', 'pod-1'], ['busybox:3', '19', 'pod-2']]) {
    present(record(image, revision, uid));
    page.rerender(<Page />);
    await undo();
    expect(source().value).toContain(`image: ${image}`);
    expect(source().value).toContain(`uid: ${uid}`);
    expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
  }

  const saved = source().value;
  fireEvent.change(source(), { target: { value: saved.replace('busybox:3', 'local:1') } });
  await undo();
  expect(source().value).toBe(saved);
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it.each<[string, (copied: string) => string]>([
  ['edited elsewhere', (copied) => copied.replace('busybox:1', 'local:1')],
  ['as it was copied', (copied) => copied],
])('keeps YAML that is pasted back %s after the object changed, as a draft', async (_name, pasted) => {
  const page = await mountEditor(<Page />);
  const copied = source().value;
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  fireEvent.change(source(), { target: { value: pasted(copied) } });
  expect(source().value).toBe(pasted(copied));
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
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
  fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:2');
  expect(screen.getByRole('textbox', { name: 'Latest Pod YAML comparison · cart-api' })).not.toHaveAttribute('readonly');
  expect(screen.getByRole('img', { name: 'Local draft · Live Pod changed' })).toHaveTextContent(/^Draft$/);
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  // However Review is opened, a draft of an older revision is compared with the latest.
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:2');
  expect(screen.getByRole('textbox', { name: 'Latest Pod YAML comparison · cart-api' })).not.toHaveAttribute('readonly');
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  present(record('replaced:1', '19', 'pod-2'));
  page.rerender(<Page />);
  const expired = within(screen.getByRole('dialog', { name: 'Discard draft' }));
  fireEvent.click(expired.getByRole('button', { name: 'Discard' }));
  expect(expired.getByText('The saved Pod changed. Nothing was discarded.')).toBeVisible();
  fireEvent.click(expired.getByRole('button', { name: 'Cancel' }));
  expect(command('Changes')).not.toHaveAttribute('data-ov-tip');
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('busybox:1');
  expect(screen.getByRole('img', { name: /local draft.*pod replaced/i })).toHaveAccessibleDescription(/previous pod/i);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' }).value).toContain('local:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard draft' })).getByRole('button', { name: 'Discard' }));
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
  expect(screen.getByRole('region', { name: 'Resource not found' })).toBeVisible();
  expect(screen.getByLabelText('Detail connection')).not.toHaveTextContent('kind-b');
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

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

it('keeps the deletion receipt, and on a Pod made again under the name offers the draft to copy and to discard', async () => {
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
  expect(screen.getByText(/another Pod has this name now/i)).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');

  const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  try {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy draft' })); });
    expect(writeText.mock.calls[0]?.[0]).toContain('local:2');
  } finally {
    vi.unstubAllGlobals();
  }

  fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
  await settleEditorMount();
  expect(source().value).toContain('replacement:1');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it.each([
  ['retired', undefined],
  ['renewed', Object.freeze({}) as runtime.ExtensionRootV1],
] as const)('does not reset a draft when its saved witness is %s before React hears', async (_event, witness) => {
  await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Discard draft' }));
  expect(dialog.queryByText(/nothing was discarded/i)).not.toBeInTheDocument();

  vi.mocked(runtime.extensionRootOf).mockReturnValue(witness);
  fireEvent.click(dialog.getByRole('button', { name: 'Discard' }));
  expect(dialog.getByText('The saved Pod changed. Nothing was discarded.')).toBeVisible();
  expect(source().value).toContain('local:2');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Unsaved');
});

it('keeps the connection retry available while preserving a draft without its live Pod', async () => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('busybox:1', 'local:2') } });
  const retry = vi.fn(settle);
  present(initial, { state: { kind: 'unreachable' }, pod: undefined, record: undefined, currentRecord: undefined, retry });
  page.rerender(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry Pod read' }));
  expect(retry).toHaveBeenCalledOnce();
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

it('takes the schema the host tells, withdraws it while the host tells it anew, and never reads it again itself', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  try {
    await mountEditor(<Page />);
    await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'pod-schema'));
    // A window that took focus, or came back online, 30 s after the last read once read the schema again. The host does that now, when the plugin's catalog changes revision, and the editor asks for nothing.
    now.mockReturnValue(41_000);
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('online'));
    expect(source()).toHaveAttribute('data-schema', 'pod-schema');

    tellSchema(schemaAnswer(admittedSchema(), 'loading'));
    expect(source()).not.toHaveAttribute('data-schema');
    tellSchema(schemaAnswer(admittedSchema('fresh-schema')));
    expect(source()).toHaveAttribute('data-schema', 'fresh-schema');
    expect(schemaRefresh).not.toHaveBeenCalled();
    expect(asked()).toEqual([podSchemaBinding]);
  } finally {
    now.mockRestore();
  }
});

it('holds its schema binding while the editor is open, and lets it go when the editor is left', async () => {
  const page = render(<Page selected="overview" />);
  expect(holding()).toEqual([]);
  page.rerender(<Page />);
  await settleEditorMount();
  expect(holding()).toEqual([podSchemaBinding]);
  page.rerender(<Page selected="overview" />);
  expect(holding()).toEqual([]);
  page.rerender(<Page />);
  await settleEditorMount();
  await waitFor(() => expect(source()).toHaveAttribute('data-schema', 'pod-schema'));
  expect(holding()).toEqual([podSchemaBinding]);
  expect(asked()).toEqual([podSchemaBinding]);
});

const unanswered = (status: runtime.SchemaAnswer['status']): runtime.SchemaAnswer => ({
  type: 'k8s:/pods', target: { representation: initial.record.representation }, observation: status, status,
});

it.each([
  ['a first read still on its way', schemaAnswer(undefined, 'loading'), undefined, false],
  ['a binding that waits for its connection', schemaAnswer(undefined, 'idle'), undefined, false],
  ['a view that waits for a new delivery while it holds an answer', schemaAnswer(admittedSchema('held-schema'), 'loading'), undefined, false],
  ['a schema the host trusts', schemaAnswer(admittedSchema('trusted-schema')), 'trusted-schema', false],
  ['a type with no schema', schemaAnswer(unanswered('absent')), undefined, true],
  ['a plugin that cannot give its schema now', schemaAnswer(unanswered('unavailable'), 'unavailable', { code: 'UNAVAILABLE', message: 'This data cannot be reached right now.' }), undefined, true],
  ['a schema the host cannot use', schemaAnswer(unanswered('invalid'), 'failed', { code: 'INVALID_REQUEST', message: "The plugin's description of this data is not valid." }), undefined, true],
  ['a failed read', schemaAnswer(undefined, 'failed', { code: 'INTERNAL', message: 'This data could not be read.' }), undefined, true],
  ['a denial', schemaAnswer(undefined, 'denied', { code: 'FORBIDDEN', message: 'Access to this data was refused.' }), undefined, true],
  ['a denial while the view holds an earlier answer', schemaAnswer(admittedSchema('earlier-schema'), 'denied', { code: 'FORBIDDEN', message: 'Access to this data was refused.' }), undefined, true],
  ['a type the catalog does not have', schemaAnswer(undefined, 'not-found'), undefined, true],
] as const)('draws the editor for %s', async (_state, told, schema, unavailable) => {
  tellSchema(told);
  await mountEditor(<Page />);
  if (schema === undefined) expect(source()).not.toHaveAttribute('data-schema');
  else expect(source()).toHaveAttribute('data-schema', schema);
  expect(source()).toBeVisible();
  if (unavailable) {
    const indicator = screen.getByRole('img', { name: 'Live source · Schema assistance unavailable' });
    expect(indicator).toHaveAccessibleDescription(/schema validation and completions are unavailable/i);
    expect(screen.getByRole('status', { name: 'Pod editor feedback' })).toHaveTextContent(/schema assistance unavailable/i);
  } else {
    expect(screen.getByRole('img', { name: 'Live source' })).not.toHaveAccessibleDescription();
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
  capability = true, live = true, acquired = true, readable = true, denied = false, representation = host.record.representation.id,
} = {}): runtime.ResolvedResourceTarget {
  const { address } = host.record.reference;
  const scope = [
    { dimension: 'namespace', match: 'oneOf', values: [address.scope[0].value] },
    { dimension: 'name', match: 'oneOf', values: [address.id] },
  ] as const;
  const exact: runtime.ResolvedResourceTarget = {
    ...target,
    target: { route: host.route, provider: address.provider, authority: address.authority, type: address.type, representation, scope },
  };
  vi.mocked(runtime.useConnectionReadiness).mockReturnValue({ phase: 'connected', connect: settle } as never);
  vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: {
    data: [{ type: address.type, capabilities: [{ operation: 'enumerate' }, ...(capability ? [{ operation: 'sourceUpdates' }] : [])] }],
  } } as never);
  vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: exact } as never);
  // The host follows the object when the plugin can follow the collection that holds it; the runtime keeps the record through a denial.
  objectDelivery += 1;
  const phase: runtime.DataPhase = denied ? 'denied' : readable && acquired ? 'ready' : 'loading';
  objectTold = {
    data: [host],
    state: {
      phase, freshness: !denied && capability && live ? 'live' : 'stale', coverage: 'complete', source: { owner: 'sessions', key: 'audience:digest' },
      ...(denied ? { error: { code: 'FORBIDDEN', message: 'Access refused' } } : {}),
    },
    generation: objectDelivery,
    refresh: settle,
  };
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
  // The host took the object back with the denial, though the runtime keeps its record: the visit holds nothing of the manifest.
  expect(first.queryByRole('textbox', { name: yamlName })).not.toBeInTheDocument();

  following(host, { readable: false });
  page.rerender(visits(true));
  await settleEditorMount();
  const second = within(screen.getByRole('region', { name: 'New visit' }));
  // A delivery that is not `ready` does not release the denial: both visits hold nothing of the manifest until the host vouches for it.
  for (const visit of [first, second]) {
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
] as const)('keeps a %s draft private while its connection is unavailable', async (pageName, kind) => {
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
  expect(screen.getByRole('region', { name: 'Resource not found' })).toBeVisible();
  expect(screen.getByLabelText('Detail connection')).not.toHaveTextContent('kind-b');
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
  if (page !== 'pod') following(host);
  tellSchema(schemaAnswer(admittedSchema('workload-schema', host)));
  const location = at(page);
  const mounted = render(<Page location={location} selected="overview" />);
  expect(screen.getByRole('region', { name: 'Overview' })).toBeVisible();
  expect(asked()).toEqual([]);
  mounted.rerender(<Page location={location} />);
  await settleEditorMount();
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: `${kind} YAML · cart-api` });
  expect(yaml.value).toContain(`apiVersion: ${apiVersion}\nkind: ${kind}\n`);
  expect(yaml).not.toHaveAttribute('readonly');
  await waitFor(() => expect(yaml).toHaveAttribute('data-schema', 'workload-schema'));
  expect(asked()).toEqual([{ source: 'schema', plugin: 'kubernetes', connection, type: host.record.reference.address.type }]);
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
  expect(asked()).toEqual([]);
});

it.each([
  ['a retained acquisition', { acquired: false }],
  ['an observation outside the bound representation', { representation: 'kubernetes.object.v1/apps/v1beta1' }],
] as const)('withholds %s without requesting schema', async (_case, options) => {
  following(workload('k8s:apps/deployments'), options);
  await mountEditor(<Page location={at('deployment')} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Deployment YAML · cart-api' })).not.toBeInTheDocument();
  expect(asked()).toEqual([]);
});

it('neither starts nor checks a draft from the retained rows of a following view with a sequence gap', async () => {
  const host = workload('k8s:apps/deployments');
  const location = at('deployment');
  following(host, { readable: false });
  const page = await mountEditor(<Page location={location} />);
  expect(screen.getByText('Manifest unavailable')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Deployment YAML · cart-api' })).not.toBeInTheDocument();
  expect(asked()).toEqual([]);

  following(host);
  page.rerender(<Page location={location} />);
  await settleEditorMount();
  const yaml = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Deployment YAML · cart-api' });
  expect(yaml).not.toHaveAttribute('readonly');
  fireEvent.change(yaml, { target: { value: yaml.value.replace('track: saved', 'track: local') } });
  following(host, { readable: false });
  page.rerender(<Page location={location} />);
  expect(yaml.value).toContain('track: local');
  const check = screen.getByRole('button', { name: 'Check' });
  expect(check).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByRole('img', { name: 'Local draft · Live source unavailable' })).toBeVisible();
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
  expect(asked()).toEqual([]);
  const partial = expect(screen.getByRole('status', { name: 'Job editor feedback' }));
  if (format === 'partial raw') partial.toHaveTextContent('it cannot be saved');
  else partial.not.toHaveTextContent('it cannot be saved');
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
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  following(workload('k8s:batch/cronjobs', '18', 'latest'));
  mounted.rerender(<Page location={location} />);
  const dialog = within(screen.getByRole('dialog', { name: 'Discard draft' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Discard' }));
  expect(dialog.getByText('The saved CronJob changed. Nothing was discarded.')).toBeVisible();
  expect(yaml.value).toContain('track: local');
  expect(yaml.value).toContain('resourceVersion: "17"');
});

it('reads the object again after a Save where the page does not follow it: nothing else brings the stored object', async () => {
  const reread = vi.fn(async () => undefined);
  unfollowed(reread);
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(sent()).toHaveLength(1);
  expect(reread).toHaveBeenCalledOnce();
});

it('does not read again after a Save that was refused', async () => {
  const reread = vi.fn(async () => undefined);
  unfollowed(reread);
  hostSupport.runAction.mockResolvedValue({ status: 'denied' });
  await mountEditor(<Page />);
  editImage();
  await act(async () => { save(); });
  expect(reread).not.toHaveBeenCalled();
});

it('resets a draft of an object that is not followed from what was read', async () => {
  unfollowed();
  await mountEditor(<Page />);
  editImage();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard draft' })).getByRole('button', { name: 'Discard' }));
  await settleEditorMount();
  expect(source().value).toContain('busybox:1');
  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
});

it('does not call the source live where the page follows nothing', async () => {
  unfollowed();
  await mountEditor(<Page />);
  expect(screen.queryByText(/live/i)).not.toBeInTheDocument();
  expect(screen.queryByRole('img', { name: /live/i })).not.toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Last read source' })).toBeInTheDocument();
});

/** The YAML of Review, whichever it is compared with. */
const typedReview = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /(Pod YAML diff|Latest Pod YAML comparison) · cart-api/ });
const openReview = () => { fireEvent.click(screen.getByRole('button', { name: 'Review changes' })); };
/** One more letter after the image, as a person types it. */
const type = (letter: string) => {
  fireEvent.change(typedReview(), { target: { value: typedReview().value.replace(/(image: local:\d*)/, `$1${letter}`) } });
};

it.each<[string, () => Promise<void> | void]>([
  ['from the views', openReview],
  ['by Changes after the object had changed', () => { present(record('remote:2', '18')); compare(); }],
  ['by Compare after a save the cluster refused, before the change has arrived', async () => {
    hostSupport.runAction.mockResolvedValue({ status: 'error', code: 'CONFLICT', message: 'The resource changed.' });
    await act(async () => { save(); });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  }],
])('loses no letter typed in Review opened %s, as the object goes on changing', async (_name, opens) => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  await opens();
  page.rerender(<Page />);
  const document = typedReview().getAttribute('data-document')!;
  type('3');

  for (const [image, version, letter] of [['remote:4', '19', '4'], ['remote:5', '20', '5']]) {
    present(record(image, version));
    page.rerender(<Page />);
    // The same document, and still typed in: a new one would open at its top and take no letter. It is compared with the new version.
    expect(typedReview()).toHaveAttribute('data-document', document);
    expect(typedReview()).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('Original YAML')).toHaveTextContent(image);
    type(letter);
  }

  expect(typedReview().value).toContain('image: local:2345');
  fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
  expect(source().value).toContain('image: local:2345');
});

it('saves a draft that took the latest resourceVersion over in Review', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  openReview();
  fireEvent.change(typedReview(), { target: { value: typedReview().value.replace("resourceVersion: \"17\"", "resourceVersion: \"18\"") } });
  expect(typedReview().value).toContain('resourceVersion: "18"');
  save();
  expect(printed('Changed underneath')).toHaveTextContent('/spec/containers');
});

// Over a newer object, what the draft holds of the cluster's own members is not carried onto it: it neither stops the save nor goes back to the cluster.
it('saves the person’s change over a newer object with the cluster’s own members as the cluster has them', async () => {
  const page = await mountEditor(<Page />);
  present(statused('17', 'Pending'));
  page.rerender(<Page />);
  editImage('local:2');
  fireEvent.change(source(), { target: { value: source().value.replace('resourceVersion: "17"', 'resourceVersion: "5"').replace('phase: Pending', 'phase: Mine') } });
  present(statused('18', 'Running'));
  page.rerender(<Page />);
  await act(async () => { save(); });
  expect(sent()[0].input).toStrictEqual(runtime.jsonToValue({
    object: {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'cart-api', namespace: 'checkout', uid: 'pod-1', resourceVersion: '18' },
      spec: { containers: [{ name: 'app', image: 'local:2' }] },
      status: { phase: 'Running' },
    },
    expectedRevision: '18',
  }));
});

it('sends nothing over a newer object where the draft changes only what the cluster owns, and says whose it is', async () => {
  const page = await mountEditor(<Page />);
  fireEvent.change(source(), { target: { value: source().value.replace('resourceVersion: "17"', 'resourceVersion: "5"') } });
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  await act(async () => { save(); });
  expect(sent()).toEqual([]);
  expect(printed('Not saved')).toHaveTextContent('The cluster owns /metadata/resourceVersion.');
});

it('keeps a draft typed in Review where it is when the read is on its way again underneath', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  openReview();
  const document = typedReview().getAttribute('data-document')!;

  present(initial, { currentRecord: undefined, currentTarget: undefined, live: false });
  page.rerender(<Page />);

  expect(typedReview()).toHaveAttribute('data-document', document);
  expect(typedReview()).not.toHaveAttribute('readonly');
  type('3');
  expect(typedReview().value).toContain('image: local:23');
});

const reviewed = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Pod YAML diff · cart-api' });
const compare = () => fireEvent.click(screen.getByRole('button', { name: 'Changes' }));

it('keeps the comparison in one document while the object goes on changing, so that it stays where it was scrolled to', async () => {
  const page = await mountEditor(<Page />);
  editImage('local:2');
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  compare();
  const comparison = () => screen.getByRole('textbox', { name: 'Latest Pod YAML comparison · cart-api' });
  const opened = comparison().getAttribute('data-document')!;
  present(record('remote:3', '19'));
  page.rerender(<Page />);
  expect(screen.getByLabelText('Original YAML')).toHaveTextContent('remote:3');
  expect(comparison()).toHaveAttribute('data-document', opened);
});

// The comparison does not say which change was an Undo. An older text of the object, its resourceVersion with it, is not one that a person types.
it('does not take an older text of the object that Undo gives back in Review for a draft', async () => {
  const page = await mountEditor(<Page />);
  const older = source().value;
  present(record('remote:2', '18'));
  page.rerender(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));

  await act(async () => { fireEvent.change(reviewed(), { target: { value: older } }); });

  expect(screen.getByLabelText('Unsaved draft')).toHaveTextContent('Clean');
  expect(reviewed().value).toContain('remote:2');
});
