import { ResourceGlyph, VisualSourceProvider } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { ResourceType } from '@omniviewdev/runtime/ui/v2';
import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { objectsIn, useObjects } from './index';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), useResourceTypes: vi.fn(), useConnections: vi.fn() }));

afterEach(cleanup);

const served = (type: string, displayName: string, operations: readonly string[] = ['get']) => ({ type, displayName, identityDimensions: [{ name: 'namespace', allowEmpty: false }], queryDimensions: [], representations: [], capabilities: operations.map((operation) => ({ operation })) }) as unknown as ResourceType;

/** The glyph on screen for an object, by what the store holds. */
function drawn(object: { readonly group: string; readonly kind: string }, styles: Readonly<Record<string, string>> = {}, types: readonly ResourceType[] = []) {
  const held = new Map(Object.entries(styles).map(([key, icon], at) => [key, { id: at + 1, icon }]));
  const source = { get: (key: string) => held.get(key), subscribe: () => () => undefined };
  const { container } = render(<VisualSourceProvider source={source}><ResourceGlyph {...objectsIn(types).objectGlyph(object)} decorative /></VisualSourceProvider>);
  const glyph = container.querySelector('[data-ov-glyph]')?.getAttribute('data-ov-glyph');
  cleanup();
  return glyph;
}

describe('the glyph drawn for an object', () => {
  it("is the plugin's own for a kind it draws, while the store holds nothing, also where the group is wrong or empty", () => {
    expect(drawn({ group: 'apps', kind: 'Deployment' })).toBe('rocket');
    expect(drawn({ group: 'extensions', kind: 'Deployment' })).toBe('rocket');
    expect(drawn({ group: '', kind: 'Deployment' })).toBe('rocket');
    expect(drawn({ group: 'example.com', kind: 'Widget' })).toBe('box');
  });

  it("is the store's for a kind that no cluster serves, asked by its group and the plural that kubectl guesses", () => {
    expect(drawn({ group: 'monitoring.coreos.com', kind: 'ServiceMonitor' }, { 'like:kubernetes/k8s:monitoring.coreos.com/servicemonitors?{}': 'bell' })).toBe('bell');
  });

  it('is that of the one type that can be read where two serve a kind, and the look of the group where none says which', () => {
    const one = [served('k8s:a.io/templates', 'Template'), served('k8s:a.io/processedtemplates', 'Template', ['create'])];
    expect(drawn({ group: 'a.io', kind: 'Template' }, { 'type:kubernetes/k8s:a.io/templates': 'star' }, one)).toBe('star');
    expect(objectsIn(one).objectTarget({ group: 'a.io', kind: 'Template', name: 'x', namespace: 'shop' })).toMatchObject({ params: { type: 'k8s:a.io/templates' } });

    const two = [served('k8s:a.io/templates', 'Template'), served('k8s:a.io/others', 'Template')];
    expect(drawn({ group: 'a.io', kind: 'Template' }, { 'like:kubernetes/k8s:a.io/templates?{}': 'bell' }, two)).toBe('bell');
    expect(objectsIn(two).objectTarget({ group: 'a.io', kind: 'Template', name: 'x', namespace: 'shop' })).toBeUndefined();
  });
});

describe('the last catalog of a connection', () => {
  const types = [served('k8s:a.io/widgets', 'Widget')];
  const widget = { group: 'a.io', kind: 'Widget', name: 'x', namespace: 'shop' };
  const read = (data: readonly ResourceType[] | undefined) => vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: { data } } as never);
  const listed = (...ids: readonly string[]) => vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: ids.map((id) => ({ id })) } } as never);
  const open = (connection: string) => renderHook((props) => useObjects('kubernetes', props.connection), { initialProps: { connection } });
  const linked = (hook: ReturnType<typeof open>) => hook.result.current.objectTarget(widget) !== undefined;

  it('stands while it reconnects, and is never that of another', () => {
    listed('one', 'two');
    read(types);
    const hook = open('one');
    read(undefined);
    hook.rerender({ connection: 'one' });
    expect(linked(hook)).toBe(true);
    hook.rerender({ connection: 'two' });
    expect(linked(hook)).toBe(false);
  });

  it('goes with its connection', () => {
    listed('gone');
    read(types);
    const hook = open('gone');
    listed();
    read(undefined);
    hook.rerender({ connection: 'gone' });
    listed('gone');
    hook.rerender({ connection: 'gone' });
    expect(linked(hook)).toBe(false);
  });

  it('is kept for the last eight connections only', () => {
    const ids = Array.from({ length: 9 }, (_, at) => `c${at}`);
    listed(...ids);
    read(types);
    const hook = open(ids[0]);
    for (const connection of ids) hook.rerender({ connection });
    read(undefined);
    hook.rerender({ connection: ids[1] });
    expect(linked(hook)).toBe(true);
    hook.rerender({ connection: ids[0] });
    expect(linked(hook)).toBe(false);
  });
});
