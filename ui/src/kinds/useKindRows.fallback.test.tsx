import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KINDS } from '../kinds';
import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from '../sidebar/scope';
import { fake, type FakeRead } from '../sidebar/testing';

import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import { kindFilterListSource, kindListSource } from './source';
import { hostRecord } from './testing';
import { useKindRows } from './useKindRows';

// A choice above the cap is read as ONE source of every namespace, and the page keeps the rows of the namespaces chosen (`readPlan`). A person who may list in some namespaces and not in the cluster is refused that read, and would be refused at nine
// namespaces what is allowed at eight. So when the read of every namespace is refused the page reads the namespaces chosen on their own, for that choice in that connection: one source more, opened only after the refusal, and not again for the same
// choice. The runtime is the fake of the sidebar's tests (`../sidebar/testing.ts`), which keeps every read, so that what is opened and what is let go can be counted. The factory loads the fakes itself: `vi.mock` is hoisted above the imports.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('../sidebar/testing');
  return { ...actual, ...fakes };
});

const FORBIDDEN = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };

const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });
/** One more namespace than the cap, and as many others. Each list is sorted, as the backend is handed them. */
const NINE = Array.from({ length: MAX_NAMESPACE_READS + 1 }, (_, index) => `ns-${String(index)}`);
const OTHER_NINE = NINE.map((name) => name.replace('ns-', 'zone-'));

const pod = (name: string, namespace: string) => hostRecord({ metadata: { name, namespace }, status: { phase: 'Running' } }, `row:${namespace}/${name}`);

type Props = { readonly connection: string; readonly scope: NamespaceScope };
let mounted = 0;
const mount = (scope: NamespaceScope, connection = 'kind-a', pluginID = `fallback-${++mounted}`) =>
  renderHook((props: Props) => useKindRows(podDefinition, { pluginID, connectionID: props.connection, scope: props.scope, filterList: true }), { initialProps: { connection, scope } });

/** The sources the page's collection opened, in the order they opened, and the ones it holds now. */
const sources = () => fake.reads.filter((read) => read.collection);
const held = () => sources().filter((read) => read.observers > 0);
const namespacesOf = (reads: readonly FakeRead[]) => reads.map((read) => read.namespaces);

const refuse = async (read: FakeRead | undefined) => {
  await act(async () => {
    fake.answer(read as FakeRead, { error: FORBIDDEN });
  });
};
const give = (read: FakeRead | undefined, records: readonly HostRecord[]) => {
  act(() => {
    fake.answer(read as FakeRead, { records });
  });
};

beforeEach(() => {
  fake.reset(KINDS);
});

afterEach(cleanup);

describe('a choice above the cap, when the read of every namespace is refused', () => {
  it('reads every namespace through one source to begin with: the namespaces chosen are not opened before a refusal', () => {
    const { result } = mount(oneOf(...NINE));

    expect(namespacesOf(sources())).toEqual([undefined]);
    expect(result.current.read).toEqual(ALL_NAMESPACES);
  });

  it('reads the namespaces chosen on their own when it is refused: their rows arrive, with exactly one source more, and the page holds one', async () => {
    const { result } = mount(oneOf(...NINE));

    await refuse(sources()[0]);

    expect(namespacesOf(sources())).toEqual([undefined, NINE]);
    expect(namespacesOf(held())).toEqual([NINE]);
    expect(result.current.state).toEqual({ kind: 'loading' });
    expect(result.current.read).toEqual(oneOf(...NINE));

    give(sources()[1], [pod('a', NINE[0] ?? ''), pod('b', NINE[8] ?? '')]);

    await waitFor(() => expect(result.current.rows.map((row) => row.name)).toEqual(['a', 'b']));
    expect(result.current).toMatchObject({ state: { kind: 'loaded' }, complete: true, loaded: 2, count: { kind: 'exact', value: '2' } });
    expect(sources()).toHaveLength(2);
  });

  it('distinguishes an empty scoped preview from loading and discards its binding on fallback', async () => {
    const { result } = mount(oneOf(...NINE));
    const source = () => kindFilterListSource(result.current, 'Pods');
    const widePage = fake.pending((read) => !read.collection && read.pageSize > 1)[0] as FakeRead;

    act(() => {
      fake.answer(widePage, { nextCursor: 'more', count: { kind: 'estimate', value: '1000' }, records: [pod('other-scope', 'elsewhere')] });
    });
    await waitFor(() => expect(source().filtering.received).toBe('page'));
    const wideKey = source().filtering.contextKey;
    expect(source()).toMatchObject({ rows: [], complete: false, state: { kind: 'ready' },
      filtering: { received: 'page', enumeration: 'partial', access: 'readable' } });
    expect(result.current.firstCount).toBeUndefined();

    await refuse(sources()[0]);
    expect(source()).toMatchObject({ rows: [], filtering: { received: 'none' } });
    expect(source().filtering.contextKey).not.toBe(wideKey);

    give(sources()[1], [pod('authorized', NINE[0] ?? '')]);
    await waitFor(() => expect(source().rows.map((row) => row.name)).toEqual(['authorized']));
    expect(source().filtering).toMatchObject({ received: 'snapshot', access: 'readable', enumeration: 'exhausted' });
    expect(namespacesOf(sources())).toEqual([undefined, NINE]);
  });

  it('keeps a compact filter binding for a large scope and distinguishes a changed namespace', async () => {
    const selected = Array.from({ length: 256 }, (_, index) => `${String(index).padStart(3, '0')}-${'a'.repeat(59)}`);
    const { result, rerender } = mount(oneOf(...selected));
    give(sources()[0], [pod('in-scope', selected[0] ?? '')]);
    await waitFor(() => expect(result.current.rows.map((row) => row.name)).toEqual(['in-scope']));
    const saved = {
      version: 1,
      text: 'x',
      clauses: [{ field: 'node', values: ['worker-01'] }],
      contextKey: kindFilterListSource(result.current, 'Pods').filtering.contextKey,
    };
    expect(new TextEncoder().encode(JSON.stringify(saved)).byteLength).toBeLessThan(8192);

    rerender({ connection: 'kind-a', scope: oneOf(...[...selected].reverse()) });
    expect(kindFilterListSource(result.current, 'Pods').filtering.contextKey).toBe(saved.contextKey);

    rerender({ connection: 'kind-a', scope: oneOf(...selected.slice(0, -1), `255-${'b'.repeat(59)}`) });
    await waitFor(() => expect(result.current.rows.map((row) => row.name)).toEqual(['in-scope']));
    expect(kindFilterListSource(result.current, 'Pods').filtering.contextKey).not.toBe(saved.contextKey);
    expect(sources()).toHaveLength(1);
  });

  it('falls back for a refusal that comes after rows were shown too: the failure kept beside them', async () => {
    const { result } = mount(oneOf(...NINE));
    give(sources()[0], [pod('a', NINE[0] ?? '')]);
    await waitFor(() => expect(result.current.rows.map((row) => row.name)).toEqual(['a']));
    const before = kindFilterListSource(result.current, 'Pods').filtering.contextKey;

    await act(async () => {
      fake.degrade(sources()[0] as FakeRead, FORBIDDEN);
    });

    expect(namespacesOf(sources())).toEqual([undefined, NINE]);
    expect(namespacesOf(held())).toEqual([NINE]);
    expect(kindFilterListSource(result.current, 'Pods')).toMatchObject({ rows: [], filtering: { received: 'none' } });
    expect(kindFilterListSource(result.current, 'Pods').filtering.contextKey).not.toBe(before);
  });

  it('does not fall back again: a refusal of the namespaces read on their own is the refusal for that choice, and its words name them', async () => {
    const { result, rerender } = mount(oneOf(...NINE));

    await refuse(sources()[0]);
    await refuse(sources()[1]);

    expect(result.current.state.kind).toBe('denied');
    expect(sources()).toHaveLength(2);
    expect(kindListSource(result.current, 'Pods').state).toEqual({
      kind: 'failed',
      message: 'You do not have permission to list Pods in the namespaces ns-0, ns-1, ns-2, ns-3, ns-4, ns-5, ns-6, ns-7 and ns-8.',
    });

    // A new object that says the same choice is the same attempt.
    rerender({ connection: 'kind-a', scope: oneOf(...[...NINE].reverse()) });

    expect(result.current.state.kind).toBe('denied');
    expect(sources()).toHaveLength(2);
  });

  it('tries the read of every namespace again when the choice changes: a fresh attempt, and the namespaces of the new choice on their own after a refusal', async () => {
    const { result, rerender } = mount(oneOf(...NINE));
    await refuse(sources()[0]);
    give(sources()[1], [pod('a', NINE[0] ?? '')]);

    rerender({ connection: 'kind-a', scope: oneOf(...OTHER_NINE) });

    expect(namespacesOf(sources())).toEqual([undefined, NINE, undefined]);
    expect(namespacesOf(held())).toEqual([undefined]);
    expect(result.current.read).toEqual(ALL_NAMESPACES);

    await refuse(sources()[2]);

    expect(namespacesOf(sources())).toEqual([undefined, NINE, undefined, OTHER_NINE]);
    expect(namespacesOf(held())).toEqual([OTHER_NINE]);
  });

  it('tries the read of every namespace again in another connection: the refusal was of the connection that said it', async () => {
    const { result, rerender } = mount(oneOf(...NINE), 'kind-a');
    await refuse(sources()[0]);
    expect(namespacesOf(held())).toEqual([NINE]);

    rerender({ connection: 'kind-b', scope: oneOf(...NINE) });

    expect(held().map((read) => [read.connection, read.namespaces])).toEqual([['kind-b', undefined]]);
    expect(result.current.read).toEqual(ALL_NAMESPACES);
  });

  it('cancels a queued narrow read when the connection changes before it starts', async () => {
    const scope = oneOf(...NINE);
    const { rerender } = mount(scope);
    act(() => {
      fake.answer(sources()[0] as FakeRead, { error: FORBIDDEN });
    });
    rerender({ connection: 'kind-b', scope });
    await act(async () => {});

    expect(held().map((read) => [read.connection, read.namespaces])).toEqual([['kind-b', undefined]]);
    rerender({ connection: 'kind-a', scope });
    expect(held().map((read) => [read.connection, read.namespaces])).toEqual([['kind-a', undefined]]);
    expect(namespacesOf(sources())).toEqual([undefined, undefined, undefined]);
  });

  it('does not mistake a connection that refuses the person for a list that does: the read of every namespace is still the first one when the connection is back', () => {
    fake.set({ phase: 'forbidden' });
    mount(oneOf(...NINE));

    act(() => {
      fake.set({ phase: 'connected' });
    });

    expect(namespacesOf(sources())).toEqual([undefined]);
  });

  it('opens no other source for a refusal where there is nothing to fall back to: a choice within the cap', async () => {
    const { result } = mount(oneOf('a', 'b'));

    await refuse(sources()[0]);

    expect(result.current.state.kind).toBe('denied');
    expect(namespacesOf(sources())).toEqual([['a', 'b']]);
  });

  it('opens no other source for a refusal of a kind that lives in no namespace, whatever is chosen', async () => {
    const { result } = renderHook(() => useKindRows(nodeDefinition, { connectionID: 'kind-a', scope: oneOf(...NINE) }));

    await refuse(sources()[0]);

    expect(result.current.state.kind).toBe('denied');
    expect(namespacesOf(sources())).toEqual([undefined]);
  });
});
