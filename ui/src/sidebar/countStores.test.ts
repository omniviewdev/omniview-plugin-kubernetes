import { afterEach, describe, expect, it, vi } from 'vitest';

import { forgetSidebarCounts, lastCount, storeOf } from './countStores';
import { openKey, publishOpenCount, resetOpenCounts } from './openCounts';
import { ALL_NAMESPACES, type NamespaceScope } from './scope';

// What the plugin knows of a kind's size without reading anything: an open list's number, or what the sidebar last answered.
const pods = { type: 'k8s:/pods', namespaced: true };
const nodes = { type: 'k8s:/nodes', namespaced: false };
const few: NamespaceScope = { kind: 'oneOf', namespaces: ['checkout', 'shop'] };
const keyOf = (type: string, scope: NamespaceScope = ALL_NAMESPACES) => openKey('kubernetes', 'kind-a', type, scope);
const known = (kind: typeof pods, scope: NamespaceScope = ALL_NAMESPACES) => lastCount('kubernetes', 'kind-a', kind, scope);

afterEach(() => {
  resetOpenCounts();
  forgetSidebarCounts();
});

describe('lastCount', () => {
  it('has no number for a kind nothing counted, and the sidebar\'s answer once it has one', () => {
    expect(known(pods)).toBeUndefined();
    storeOf('kubernetes').seed(keyOf(pods.type), 7);
    expect(known(pods)).toBe(7);
  });

  it('says the number of an open list before the sidebar\'s own answer, which stands while the list is pending, and nothing for a list that cannot count', () => {
    storeOf('kubernetes').seed(keyOf(pods.type), 7);
    const pending = publishOpenCount(keyOf(pods.type), undefined);
    expect(known(pods)).toBe(7);

    const counted = publishOpenCount(keyOf(pods.type), 5_000);
    expect(known(pods)).toBe(5_000);

    counted.withdraw();
    pending.withdraw();
    publishOpenCount(keyOf(pods.type), null);
    expect(known(pods)).toBeUndefined();
  });

  it('says the sum of the namespaces chosen when every one is known, and the number of a list of that very choice when one is not', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      const store = storeOf('kubernetes');
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['checkout'] }), 1_500);
      expect(known(pods, few)).toBeUndefined();

      vi.advanceTimersByTime(1_000);
      store.seed(keyOf(pods.type, few), 900);
      expect(known(pods, few)).toBe(900);

      // Both parts are read after the list went: the sum is the newer answer.
      vi.advanceTimersByTime(1_000);
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['checkout'] }), 1_500);
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['shop'] }), 700);
      expect(known(pods, few)).toBe(2_200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the number of a list of several namespaces that went after the parts were read, and the sum of the parts once they are read again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      const store = storeOf('kubernetes');
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['checkout'] }), 1);
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['shop'] }), 2);
      expect(known(pods, few)).toBe(3);

      vi.advanceTimersByTime(1_000);
      store.seed(keyOf(pods.type, few), 12);
      expect(known(pods, few)).toBe(12);

      vi.advanceTimersByTime(1_000);
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['shop'] }), 5);
      expect(known(pods, few)).toBe(12);
      store.seed(keyOf(pods.type, { kind: 'oneOf', namespaces: ['checkout'] }), 4);
      expect(known(pods, few)).toBe(9);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a kind that lives in no namespace the same in any choice, and takes an estimate for its number', () => {
    storeOf('kubernetes').seed(keyOf(nodes.type), { value: 40, approximate: true } as never);
    expect(lastCount('kubernetes', 'kind-a', nodes, few)).toBe(40);
  });

  it('does not take another connection\'s number for this one\'s', () => {
    storeOf('kubernetes').seed(openKey('kubernetes', 'kind-b', pods.type, ALL_NAMESPACES), 9);
    expect(known(pods)).toBeUndefined();
  });
});
