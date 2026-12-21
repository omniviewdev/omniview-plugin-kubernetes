import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useRefreshes } from './useRefreshes';

// The page's Refresh and the sections that hear it: a listener is called when Refresh is pressed, before the page reads what it holds, and for no other reason.

describe('the page\'s Refresh', () => {
  it('tells each listener, and then refreshes what the page holds, each time it is pressed', async () => {
    const order: string[] = [];
    const refresh = vi.fn(() => { order.push('page'); return Promise.resolve(); });
    const { result } = renderHook(() => useRefreshes(refresh));
    result.current.onRefresh(() => { order.push('first'); });
    result.current.onRefresh(() => { order.push('second'); });

    await act(async () => { await result.current.refresh(); });
    await act(async () => { await result.current.refresh(); });
    expect(order).toEqual(['first', 'second', 'page', 'first', 'second', 'page']);
  });

  it('tells nothing to a listener that has let go, and does not tell one listener twice for being subscribed twice', async () => {
    const heard = vi.fn();
    const refresh = vi.fn(() => Promise.resolve());
    const { result } = renderHook(() => useRefreshes(refresh));
    const stop = result.current.onRefresh(heard);
    result.current.onRefresh(heard);
    await act(async () => { await result.current.refresh(); });
    expect(heard).toHaveBeenCalledTimes(1);

    stop();
    await act(async () => { await result.current.refresh(); });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('refreshes the page even when nothing listens, and keeps the same subscription for as long as the page is open', async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { result, rerender } = renderHook(({ read }) => useRefreshes(read), { initialProps: { read: refresh } });
    const { onRefresh } = result.current;
    rerender({ read: refresh });
    expect(result.current.onRefresh).toBe(onRefresh);

    await act(async () => { await result.current.refresh(); });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('settles only when the host has taken every card\'s request: a request still being made keeps the refresh pending', async () => {
    const card = Promise.withResolvers<void>();
    const { result } = renderHook(() => useRefreshes(() => Promise.resolve()));
    result.current.onRefresh(() => card.promise);
    let done = false;

    const pressed = result.current.refresh().then(() => {
      done = true;
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(done).toBe(false);

    card.resolve();
    await act(async () => {
      await pressed;
    });
    expect(done).toBe(true);
  });

  it('announces a refresh whose card request the host could not take as a failure, after the page and the other cards were asked', async () => {
    const other = vi.fn();
    const refresh = vi.fn(() => Promise.resolve());
    const { result } = renderHook(() => useRefreshes(refresh));
    result.current.onRefresh(() => Promise.reject(new Error('card')));
    result.current.onRefresh(other);

    await act(async () => {
      await expect(result.current.refresh()).rejects.toThrow('card');
    });
    expect(other).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('lets a refusal of the page\'s read reach the person who pressed it, after every listener was told', async () => {
    const heard = vi.fn();
    const { result } = renderHook(() => useRefreshes(() => Promise.reject(new Error('too soon'))));
    result.current.onRefresh(heard);
    await expect(result.current.refresh()).rejects.toThrow('too soon');
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
