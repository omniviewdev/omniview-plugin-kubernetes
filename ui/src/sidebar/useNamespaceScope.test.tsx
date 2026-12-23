import type { ScopeSelectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useNamespaceScope } from './useNamespaceScope';

// The scope a page reads is what the host says the person chose (`ContextV1.scope`), held as one value for as long as the choice is the same: the host may hand a new array that says the same choice at every render, and a read
// that is asked for another array opens its source again.

const choice = (...values: readonly string[]): readonly ScopeSelectionV1[] => [{ dimension: 'namespace', match: 'oneOf', values }];
const mount = (selection: readonly ScopeSelectionV1[] | undefined) => renderHook((props: { readonly selection: readonly ScopeSelectionV1[] | undefined }) => useNamespaceScope(props.selection), { initialProps: { selection } });

afterEach(cleanup);

describe('useNamespaceScope: what the person chose, as the scope the page reads', () => {
  it('is none while the host says nothing, and when it says every namespace: the page reads them all, as it did', () => {
    expect(mount(undefined).result.current).toBeUndefined();
    expect(mount([]).result.current).toBeUndefined();
    expect(mount([{ dimension: 'namespace', match: 'any' }]).result.current).toBeUndefined();
  });

  it('is the namespaces chosen, sorted and each once', () => {
    expect(mount(choice('b', 'a', 'b')).result.current).toEqual({ kind: 'oneOf', namespaces: ['a', 'b'] });
  });

  it('follows the choice: another choice is another scope, and going back to every namespace is none', () => {
    const { result, rerender } = mount(choice('a'));
    expect(result.current).toEqual({ kind: 'oneOf', namespaces: ['a'] });

    rerender({ selection: choice('a', 'b') });
    expect(result.current).toEqual({ kind: 'oneOf', namespaces: ['a', 'b'] });

    rerender({ selection: [{ dimension: 'namespace', match: 'any' }] });
    expect(result.current).toBeUndefined();
  });

  it('is the same object for as long as the choice is the same, however often the host hands a new array that says it', () => {
    const { result, rerender } = mount(choice('b', 'a'));
    const first = result.current;

    rerender({ selection: choice('b', 'a') });
    rerender({ selection: choice('a', 'b', 'a') });
    rerender({ selection: [{ dimension: 'zone', match: 'any' }, ...choice('a', 'b')] });

    expect(first).toBeDefined();
    expect(result.current).toBe(first);
  });
});
