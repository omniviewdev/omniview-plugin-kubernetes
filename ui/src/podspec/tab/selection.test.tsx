import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { selectionKey, useSelection, type SelectionPage } from './selection';

// The entry the Containers tab is on, for the page it is of: kept by the plugin and not by the tab, so that it survives the tab being left (the page keeps no component of a tab it does not show) and the object being read again, and kept for no longer than the window lives.

afterEach(cleanup);

// The store lives as long as the window does, so each test has a page of its own.
let serial = 0;
let page: SelectionPage;
beforeEach(() => {
  serial += 1;
  page = { plugin: 'kubernetes', connection: 'kind-a', kind: 'Pod', namespace: 'checkout', name: `cart-api-${String(serial)}` };
});

describe('the entry that was chosen', () => {
  it('is none until one is chosen, and is the one chosen after', () => {
    const { result } = renderHook(() => useSelection(selectionKey(page)));
    expect(result.current[0]).toBeUndefined();
    act(() => {
      result.current[1]('regular:worker');
    });
    expect(result.current[0]).toBe('regular:worker');
  });

  it('survives the tab being left: a tab that mounts again, for the same page, is on the entry that was chosen', () => {
    const first = renderHook(() => useSelection(selectionKey(page)));
    act(() => {
      first.result.current[1]('init:migrate');
    });
    first.unmount();
    expect(renderHook(() => useSelection(selectionKey(page))).result.current[0]).toBe('init:migrate');
  });

  it('is shared by the tabs that are mounted for one page, and by no other page: not another connection, namespace, kind or name', () => {
    const a = renderHook(() => useSelection(selectionKey(page)));
    const twin = renderHook(() => useSelection(selectionKey(page)));
    act(() => {
      a.result.current[1]('regular:api');
    });
    expect(twin.result.current[0]).toBe('regular:api');
    const others: readonly SelectionPage[] = [
      { ...page, connection: 'kind-b' },
      { ...page, namespace: 'monitoring' },
      { ...page, kind: 'Deployment' },
      { ...page, name: 'cart-worker' },
    ];
    for (const other of others) {
      expect(renderHook(() => useSelection(selectionKey(other))).result.current[0]).toBeUndefined();
    }
  });

  it('is told apart by the parts of the page and not by how they run together: two pages whose names join alike are two', () => {
    expect(selectionKey({ ...page, namespace: 'a/b', name: 'c' })).not.toBe(selectionKey({ ...page, namespace: 'a', name: 'b/c' }));
    expect(selectionKey({ ...page, connection: undefined })).not.toBe(selectionKey({ ...page, connection: '' }));
  });

  it('follows the page: a tab that is given another page shows that page\'s entry', () => {
    const other = { ...page, name: `${page.name}-worker` };
    const seed = renderHook(() => useSelection(selectionKey(other)));
    act(() => {
      seed.result.current[1]('regular:worker');
    });
    const { result, rerender } = renderHook(({ at }: { readonly at: SelectionPage }) => useSelection(selectionKey(at)), { initialProps: { at: page } });
    expect(result.current[0]).toBeUndefined();
    rerender({ at: other });
    expect(result.current[0]).toBe('regular:worker');
  });

  it('is forgotten for the page that was visited the longest ago, so that the window holds no more of them than it can show: the latest are kept', () => {
    const pages = Array.from({ length: 300 }, (_, index): SelectionPage => ({ ...page, name: `${page.name}-pod-${String(index)}` }));
    for (const visited of pages) {
      const { result, unmount } = renderHook(() => useSelection(selectionKey(visited)));
      act(() => {
        result.current[1]('regular:api');
      });
      unmount();
    }

    expect(renderHook(() => useSelection(selectionKey(pages[299] as SelectionPage))).result.current[0]).toBe('regular:api');
    expect(renderHook(() => useSelection(selectionKey(pages[0] as SelectionPage))).result.current[0]).toBeUndefined();
  });

  it('is not written anywhere that outlives the window: nothing of it is in the storage a reload keeps', () => {
    const { result } = renderHook(() => useSelection(selectionKey(page)));
    act(() => {
      result.current[1]('regular:worker');
    });
    expect(JSON.stringify([...Object.entries(localStorage), ...Object.entries(sessionStorage)])).not.toContain('regular:worker');
  });
});
