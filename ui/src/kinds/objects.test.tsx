import { ResourceGlyph, VisualSourceProvider } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { ResourceType } from '@omniviewdev/runtime/ui/v2';
import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { objectsIn, useObjects } from './index';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), useResourceTypes: vi.fn() }));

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
    expect(drawn({ group: 'monitoring.coreos.com', kind: 'ServiceMonitor' }, { 'like:kubernetes/k8s:monitoring.coreos.com/servicemonitors?{"kind":"ServiceMonitor"}': 'bell' })).toBe('bell');
  });

  it('is that of the one type that can be read where two serve a kind, and the look of the group where none says which', () => {
    const one = [served('k8s:a.io/templates', 'Template'), served('k8s:a.io/processedtemplates', 'Template', ['create'])];
    expect(drawn({ group: 'a.io', kind: 'Template' }, { 'type:kubernetes/k8s:a.io/templates': 'star' }, one)).toBe('star');
    expect(objectsIn(one).objectTarget({ group: 'a.io', kind: 'Template', name: 'x', namespace: 'shop' })).toMatchObject({ params: { type: 'k8s:a.io/templates' } });

    const two = [served('k8s:a.io/templates', 'Template'), served('k8s:a.io/others', 'Template')];
    expect(drawn({ group: 'a.io', kind: 'Template' }, { 'like:kubernetes/k8s:a.io/templates?{"kind":"Template"}': 'bell' }, two)).toBe('bell');
    expect(objectsIn(two).objectTarget({ group: 'a.io', kind: 'Template', name: 'x', namespace: 'shop' })).toBeUndefined();
  });
});

it("keeps a connection's catalog while it reconnects, and never gives it to another", () => {
  const answer = vi.mocked(runtime.useResourceTypes);
  const types = [served('k8s:a.io/widgets', 'Widget')];
  const read = (data: readonly ResourceType[] | undefined) => answer.mockReturnValue({ resourceTypes: { data } } as never);
  const widget = { group: 'a.io', kind: 'Widget', name: 'x', namespace: 'shop' };

  read(types);
  const { result, rerender } = renderHook(({ connection }) => useObjects('kubernetes', connection), { initialProps: { connection: 'one' } });
  expect(result.current.objectTarget(widget)).toBeDefined();

  read(undefined);
  rerender({ connection: 'one' });
  expect(result.current.objectTarget(widget)).toBeDefined();
  rerender({ connection: 'two' });
  expect(result.current.objectTarget(widget)).toBeUndefined();
});
