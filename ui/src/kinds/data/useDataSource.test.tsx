import type * as kit from '@omniviewdev/kit';
import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, renderHook, screen, within } from '@testing-library/react';
import { isValidElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KindObjectView } from '../detail/useKindObject';

import { textContent } from './content';
import { beginDraft, openKey, setValue } from './draft';
import { configMapData } from './entries';
import { configMapRecord } from './records';
import type { DraftStore } from './store';
import type { DataSpec } from './spec';
import { dataSourceOf } from './useDataSource';

// The page's source hook for a kind with a Data tab: what it adds to the page's view (the tab, its content and its count), what it says when the object cannot be read, and that it is one hook for each kind.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn() }));
vi.mock('@omniviewdev/kit', async (importOriginal) => {
  const { SourceStandIn, DiffStandIn } = await import('./testing');
  return { ...(await importOriginal<typeof kit>()), CodeEditor: SourceStandIn, DiffEditor: DiffStandIn };
});

const call = vi.mocked(runtime.callAction);
const spec: DataSpec = { noun: 'ConfigMap', covered: false, dataOf: configMapData };

const context = (name: string): ContextV1 => ({ plugin: 'kubernetes', route: { page: 'configmaps', connection: 'kind-a', params: { namespace: 'shop', name } } }) as unknown as ContextV1;

const record = configMapRecord({ data: { 'app.yaml': 'debug: false\n', greeting: 'hello' } });
const readable = (over: Partial<KindObjectView> = {}): KindObjectView => ({
  readableRecord: record,
  readableTarget: { target: {} } as never,
  refreshing: false,
  failure: undefined,
  ...over,
}) as unknown as KindObjectView;

const presented = { counts: { overview: 3 }, tabs: { overview: { kind: 'custom', content: null } } };
const source = { state: { kind: 'loaded' }, view: presented } as never;
type Run = { source: { view?: { counts: Record<string, number>; tabs: Record<string, { kind: string; content: unknown }> } } };

beforeEach(() => {
  call.mockReset();
  call.mockImplementation(async () => runtime.jsonToValue({ update: true }));
});

afterEach(() => {
  cleanup();
});

describe('dataSourceOf', () => {
  it('is one hook for each kind, the same function however often the pages are made', () => {
    expect(dataSourceOf(spec)).toBe(dataSourceOf(spec));
    expect(dataSourceOf({ ...spec })).not.toBe(dataSourceOf(spec));
  });

  it('adds the Data tab beside the tabs the page has, and the number of its keys, and leaves the rest of the view as it was', () => {
    const { result } = renderHook(() => dataSourceOf(spec)(source, readable(), undefined as never, context('settings'), 'kind-a', true));
    const view = (result.current as Run).source.view;
    expect(Object.keys(view?.tabs ?? {})).toEqual(['overview', 'data']);
    expect(view?.tabs.overview).toBe(presented.tabs.overview);
    expect(view?.tabs.data?.kind).toBe('custom');
    expect(view?.counts).toEqual({ overview: 3, data: 2 });
    expect(result.current.unsaved).toBe(false);
  });

  it('draws the tab of the object it was given: a card for each key', async () => {
    const { result } = renderHook(() => dataSourceOf(spec)(source, readable(), undefined as never, context('settings'), 'kind-a', true));
    const content = (result.current as Run).source.view?.tabs.data?.content;
    render(<>{content as never}</>);
    await act(async () => { await Promise.resolve(); });
    const names = within(screen.getByRole('list', { name: 'Keys' })).getAllByRole('listitem').map((item) => item.getAttribute('aria-label'));
    expect(names).toEqual(['app.yaml', 'greeting']);
  });

  it('hands the source back untouched while the page has no view of its own to add to', () => {
    const bare = { state: { kind: 'loading' } } as never;
    const { result } = renderHook(() => dataSourceOf(spec)(bare, readable(), undefined as never, context('settings'), 'kind-a', true));
    expect(result.current.source).toBe(bare);
    expect(result.current.unsaved).toBe(false);
  });

  it('draws no content, and no count, for a record it cannot read: it says what it is waiting for or what to do', () => {
    const run = (view: KindObjectView, exact: boolean) => {
      const { result } = renderHook(() => dataSourceOf(spec)(source, view, undefined as never, context('settings'), 'kind-a', exact));
      return result.current as Run;
    };
    const refreshing = run(readable({ readableRecord: undefined, readableTarget: undefined, refreshing: true }), true);
    expect(refreshing.source.view?.counts).toEqual({ overview: 3 });
    expect(refreshing.source.view?.tabs.data?.kind).toBe('custom');
    const elsewhere = run(readable(), false);
    render(<>{elsewhere.source.view?.tabs.data?.content as never}</>);
    expect(screen.getByText('Select a connection to open this view.')).toBeInTheDocument();
    cleanup();
    const stale = run(readable({ readableRecord: undefined, readableTarget: undefined }), true);
    render(<>{stale.source.view?.tabs.data?.content as never}</>);
    expect(screen.getByText('Refresh the resource to read its current version.')).toBeInTheDocument();
  });

  // What a person has revealed of a Secret is in its draft (`base` and `value`). The draft of a visit is held above the tab, so it must not outlive what the host vouched for.
  // The tab's element carries the store it was given: the test reaches the visit's draft through it.
  const draftOf = (content: unknown): DraftStore => {
    if (!isValidElement<{ readonly store: DraftStore }>(content)) throw new Error('The Data tab is not drawn.');
    return content.props.store;
  };
  const withDraft = (incarnation: string) => setValue(openKey(beginDraft('7', incarnation), 'greeting', textContent('revealed plaintext')), 'greeting', textContent('changed'));

  it('retires the draft when the host takes the object back, and does not bring it back with the delivery that follows', () => {
    const hook = dataSourceOf(spec);
    let view = readable();
    const { result, rerender } = renderHook(() => hook(source, view, undefined as never, context('settings'), 'kind-a', true));
    const store = draftOf((result.current as Run).source.view?.tabs.data?.content);
    store.write(withDraft('uid-settings'));
    rerender();
    expect(result.current.unsaved).toBe(true);

    view = readable({ readableRecord: undefined, readableTarget: undefined, withdrawn: true });
    rerender();
    expect(store.read()).toBeUndefined();
    expect(result.current.unsaved).toBe(false);

    view = readable();
    rerender();
    expect(store.read()).toBeUndefined();
    expect(result.current.unsaved).toBe(false);
  });

  it('retires the draft when the host says the object is gone: a deletion is a complete read without it, which is no status that takes an answer back', () => {
    const hook = dataSourceOf(spec);
    let view = readable();
    const { result, rerender } = renderHook(() => hook(source, view, undefined as never, context('settings'), 'kind-a', true));
    const store = draftOf((result.current as Run).source.view?.tabs.data?.content);
    store.write(withDraft('uid-settings'));
    rerender();
    expect(result.current.unsaved).toBe(true);

    view = readable({ readableRecord: undefined, readableTarget: undefined, deleted: true });
    rerender();
    expect(store.read()).toBeUndefined();
    expect(result.current.unsaved).toBe(false);
  });

  it('retires the draft of another incarnation before it is drawn: an object made again under its name is not the one the draft was made for', () => {
    const hook = dataSourceOf(spec);
    let view = readable();
    const { result, rerender } = renderHook(() => hook(source, view, undefined as never, context('settings'), 'kind-a', true));
    const store = draftOf((result.current as Run).source.view?.tabs.data?.content);
    store.write(withDraft('uid-settings'));

    view = readable({ readableRecord: configMapRecord({ data: { greeting: 'hello' }, uid: 'uid-replacement' }) });
    rerender();
    // The old draft is gone, and the tab is not drawn over it.
    expect(store.read()).toBeUndefined();
    expect(result.current.unsaved).toBe(false);
    render(<>{(result.current as Run).source.view?.tabs.data?.content as never}</>);
    expect(screen.getByText('Your edit was for the old object and is gone.')).toBeInTheDocument();
  });

  it('keeps a draft through a read that fails or is on its way again: only a withdrawal retires it', () => {
    const hook = dataSourceOf(spec);
    let view = readable();
    const { result, rerender } = renderHook(() => hook(source, view, undefined as never, context('settings'), 'kind-a', true));
    const store = draftOf((result.current as Run).source.view?.tabs.data?.content);
    store.write(withDraft('uid-settings'));

    view = readable({ refreshing: true, failure: { kind: 'unreachable', message: 'x' } });
    rerender();
    expect(store.read()).toBeDefined();
    expect(result.current.unsaved).toBe(true);
  });

  it('keeps the draft of one object apart from the draft of another', () => {
    const hook = dataSourceOf(spec);
    let name = 'settings';
    const { result, rerender } = renderHook(() => hook(source, readable(), undefined as never, context(name), 'kind-a', true));
    const first = (result.current as Run).source.view?.tabs.data?.content;
    name = 'other';
    rerender();
    expect((result.current as Run).source.view?.tabs.data?.content).not.toBe(first);
    expect(result.current.unsaved).toBe(false);
  });
});
