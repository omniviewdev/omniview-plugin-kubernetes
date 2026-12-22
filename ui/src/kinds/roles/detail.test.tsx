import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clusterRoleDefinition } from '../clusterroles/definition';
import { rowOf, rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { roleDefinition } from './definition';
import { SHOWN } from './matrix';

const bound: DetailSection = { kind: 'kv', id: 'boundTo', title: 'Bound to', rows: [] };
vi.mock('../../rbac/useAccessSections', () => ({ useBoundSections: vi.fn(() => ({ sections: [bound] })), useAccessSections: () => ({ sections: [] }) }));
vi.mock('../../rbac/Permissions', () => ({ Permissions: () => null }));

const { useSections, overview } = roleDefinition.detail ?? {};
const record = (object: unknown, type = roleDefinition.type, key?: string) => hostRecord(object, key, type);
const rule = (resources: readonly string[]) => ({ apiGroups: [''], resources, verbs: ['get'] });
const manyRules = Array.from({ length: SHOWN + 2 }, (_, index) => rule([`r${String(index).padStart(2, '0')}`]));
const input = (shown: ReturnType<typeof record> | undefined) => ({ pluginID: 'kubernetes', shown, record: shown, target: undefined });

afterEach(cleanup);

describe('the page of a Role and a ClusterRole', () => {
  it('shares one page: both kinds are given the same Overview and the same sections', () => {
    expect(clusterRoleDefinition.detail?.overview).toBe(overview);
    expect(clusterRoleDefinition.detail?.useSections).toBe(useSections);
  });

  it('says how many rules the role has, and no row for a role whose rules it cannot read', () => {
    expect(rowOf(overview!(record({ metadata: { name: 'r' }, rules: [rule(['pods']), rule(['nodes'])] })), 'Rules')).toBe('2');
    expect(rowOf(overview!(record({ metadata: { name: 'r' }, rules: null })), 'Rules')).toBe('0');
    expect(rowOf(overview!(record({ metadata: { name: 'r' }, rules: 'x' })), 'Rules')).toBeUndefined();
  });

  it('has the aggregation of a ClusterRole as a card of its own and none for a role that has no part in it', () => {
    const aggregating = overview!(record({ metadata: { name: 'admin' }, aggregationRule: { clusterRoleSelectors: [{ matchLabels: { a: 'b' } }] } }, clusterRoleDefinition.type));
    expect(aggregating.sections?.map((section) => section.id)).toEqual(['aggregation']);
    expect(overview!(record({ metadata: { name: 'r' }, rules: [] })).sections).toEqual([]);
  });

  it('keeps the page\'s own rows, and its labels, as before', () => {
    const host = record({ metadata: { name: 'r', labels: { team: 'a' } } });
    host.record.reference.incarnation = 'u';
    const page = overview!(host);
    expect(rowsOf(page).map(([label]) => label)).toContain('UID');
    expect(page.labels.map((tag) => tag.key)).toEqual(['team']);
  });
});

describe('the sections of a Role', () => {
  it('draws the rules of the record the page shows, then who the role is bound to', () => {
    const { result } = renderHook(() => useSections!(input(record({ metadata: { name: 'r' }, rules: [rule(['pods'])] }))));
    expect(result.current.sections.map((section) => section.id)).toEqual(['rules', 'boundTo']);
  });

  it('draws no table for a role with no rules, and none before the page has the record, but still the bound card when it has one', () => {
    expect(renderHook(() => useSections!(input(record({ metadata: { name: 'r' }, rules: [] })))).result.current.sections.map((section) => section.id)).toEqual(['boundTo']);
    expect(renderHook(() => useSections!(input(undefined))).result.current.sections.map((section) => section.id)).toEqual(['boundTo']);
  });

  it('shows the first rules and all of them after View all, and folds them again for another object', () => {
    const first = record({ metadata: { name: 'r' }, rules: manyRules }, roleDefinition.type, 'row:r');
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => useSections!(props), { initialProps: input(first) });
    const rows = () => (result.current.sections[0]?.kind === 'table' ? result.current.sections[0].rows.length : -1);
    expect(rows()).toBe(SHOWN);
    act(() => { result.current.sections[0]?.action?.onSelect(); });
    expect(rows()).toBe(SHOWN + 2);
    // The same object read again keeps its rows open; another object starts folded.
    rerender(input(record({ metadata: { name: 'r' }, rules: manyRules }, roleDefinition.type, 'row:r')));
    expect(rows()).toBe(SHOWN + 2);
    rerender(input(record({ metadata: { name: 'other' }, rules: manyRules }, roleDefinition.type, 'row:other')));
    expect(rows()).toBe(SHOWN);
  });
});
