import type { PaneContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Loaded with the file, so that its transform is ready before a test begins.
import './pane';

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn() }));
const call = vi.mocked(callAction);
const context = (page: string, connection?: string) => ({ plugin: 'kubernetes', pane: 'kustomize', open: [], route: { page, connection, params: {} } }) as unknown as PaneContextV1;
const settle = () => act(async () => { await Promise.resolve(); await new Promise(go => setTimeout(go, 0)); });
const labels = (tree: unknown) => (tree as { nodes?: readonly { label: string }[] }).nodes?.map(({ label }) => label);
const show = async (first: PaneContextV1) => {
  const { kustomizePane } = await import('./pane');
  const hook = renderHook((at: PaneContextV1) => kustomizePane.useTree!(at), { initialProps: first });
  await settle();
  return { tree: () => hook.result.current, go: async (at: PaneContextV1) => { hook.rerender(at); await settle(); } };
};
beforeEach(() => { vi.resetModules(); call.mockReset(); call.mockResolvedValue(jsonToValue({ folders: [{ id: 'f1', name: 'shop' }] })); });
afterEach(cleanup);

vi.setConfig({ testTimeout: 20_000 }); // Each test loads the modules anew.

// The host lets a plugin ask without a connection only from a page that is read in none.
it('asks nothing on a page of a cluster, and leads to the folders', async () => {
  const { tree, go } = await show(context('pods', 'work'));
  expect(call).not.toHaveBeenCalled();
  expect(tree()).toMatchObject({ state: 'ready', nodes: [{ label: 'Folders', page: 'kustomize' }] });
  await go(context('kustomize'));
  expect(labels(tree())).toEqual(['shop']);
  await go(context('pods', 'work'));
  act(() => { window.dispatchEvent(new Event('focus')); });
  await settle();
  expect(call).toHaveBeenCalledOnce();
  expect(labels(tree())).toEqual(['shop']);
});

it('says a failure only on its own page, and asks again there', async () => {
  call.mockRejectedValue(new Error('refused'));
  const { tree, go } = await show(context('home'));
  expect(labels(tree())).toEqual(['Folders']);
  await go(context('kustomize'));
  expect(tree()).toEqual({ state: 'unavailable', reason: 'failed' });
});

it('keeps the newer list when an older question is answered late', async () => {
  let late = (_: Awaited<ReturnType<typeof callAction>>) => undefined as void;
  call.mockImplementationOnce(() => new Promise(go => { late = go; }));
  const older = await show(context('kustomize'));
  expect(older.tree()).toEqual({ state: 'loading' });
  await show(context('kustomize'));
  expect(labels(older.tree())).toEqual(['shop']);
  late(jsonToValue({ folders: [{ id: 'f0', name: 'gone' }] }));
  await settle();
  expect(labels(older.tree())).toEqual(['shop']);
});
