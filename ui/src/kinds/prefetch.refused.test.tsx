import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KIND_TYPES, KINDS } from '../kinds';
import { MAX_NAMESPACE_READS, type NamespaceScope } from '../sidebar/scope';
import { fake, type FakeRead } from '../sidebar/testing';

import { podDefinition } from './pods/definition';
import { usePrefetchKind } from './prefetch';
import { useKindRows } from './useKindRows';
import { forgetWideRefusals } from './wideRefusals';

// A choice above the cap is read as every namespace, which a person who may list in some namespaces and not in the cluster is refused (`useKindRows`). A prefetch reads that same wide plan, so it would be refused it on every hover: a
// 403 in the audit log of a cluster for each of them. Once the cluster has refused it for a choice in a connection, nothing reads ahead of that list. The runtime is the fake of the sidebar's tests.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('../sidebar/testing');
  return { ...actual, ...fakes };
});

const FORBIDDEN = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };
const NINE = Array.from({ length: MAX_NAMESPACE_READS + 1 }, (_, index) => `ns-${String(index)}`);
const OTHER_NINE = NINE.map((name) => name.replace('ns-', 'zone-'));
const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });
const chosen = (values: readonly string[]): ContextV1['scope'] => [{ dimension: 'namespace', match: 'oneOf', values: [...values] }];
const ahead = (values: readonly string[]): ContextV1 => ({ plugin: 'kubernetes', route: { page: 'pods', connection: 'kind-a', params: {} }, scope: chosen(values) });

const sources = () => fake.reads.filter((read) => read.collection);

const page = (scope: NamespaceScope) =>
  renderHook(() => useKindRows(podDefinition, { pluginID: 'kubernetes', connectionID: 'kind-a', scope, filterList: true }));
const refuse = async (read: FakeRead | undefined) => {
  await act(async () => {
    fake.answer(read as FakeRead, { error: FORBIDDEN });
  });
};

beforeEach(() => {
  fake.reset(KINDS);
  forgetWideRefusals();
});

afterEach(cleanup);

describe('a list read ahead of a choice above the cap', () => {
  it('reads the wide plan while nobody has been refused it', () => {
    renderHook(() => { usePrefetchKind(podDefinition, ahead(NINE), KIND_TYPES); });

    expect(sources().map((read) => read.namespaces)).toEqual([undefined]);
  });

  it('reads nothing once the cluster has refused the wide read of that choice, however often the person hovers', async () => {
    const opened = page(oneOf(...NINE));
    await refuse(sources()[0]);
    await waitFor(() => expect(sources()).toHaveLength(2));
    opened.unmount();
    const reads = fake.reads.length;

    const first = renderHook(() => { usePrefetchKind(podDefinition, ahead(NINE), KIND_TYPES); });
    first.unmount();
    renderHook(() => { usePrefetchKind(podDefinition, ahead(NINE), KIND_TYPES); });

    expect(fake.reads).toHaveLength(reads);
  });

  it('still reads ahead for another choice, a choice within the cap, and another connection', async () => {
    const opened = page(oneOf(...NINE));
    await refuse(sources()[0]);
    await waitFor(() => expect(sources()).toHaveLength(2));
    opened.unmount();
    const reads = fake.reads.length;

    renderHook(() => { usePrefetchKind(podDefinition, ahead(OTHER_NINE), KIND_TYPES); });
    expect(fake.reads.length).toBeGreaterThan(reads);

    const within = fake.reads.length;
    renderHook(() => { usePrefetchKind(podDefinition, ahead(NINE.slice(0, MAX_NAMESPACE_READS)), KIND_TYPES); });
    expect(fake.reads.length).toBeGreaterThan(within);
  });

  it('reads ahead again once a list read the wide plan and was given it: the person may list in the cluster now', async () => {
    const opened = page(oneOf(...NINE));
    await refuse(sources()[0]);
    await waitFor(() => expect(sources()).toHaveLength(2));
    opened.unmount();

    const again = page(oneOf(...NINE));
    act(() => {
      fake.answer(sources().at(-1) as FakeRead, { records: [] });
    });
    await waitFor(() => expect(again.result.current.complete).toBe(true));
    again.unmount();
    const reads = fake.reads.length;

    renderHook(() => { usePrefetchKind(podDefinition, ahead(NINE), KIND_TYPES); });

    expect(fake.reads.length).toBeGreaterThan(reads);
  });
});
