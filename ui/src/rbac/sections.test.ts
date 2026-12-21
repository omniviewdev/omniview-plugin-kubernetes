import { describe, expect, it, vi } from 'vitest';

import type { OverviewList, OverviewSection } from '../kinds/detail/overview';

import type { Access, AccountBinding, RbacObject } from './accessRead';
import type { BoundBinding, RoleBindings } from './boundTo';
import { accessSection, boundSection, issueWords, SHOWN, type SectionState } from './sections';
import type { BackendRead } from './useBackendRead';

const state = (over: Partial<SectionState> = {}): SectionState => ({ live: true, expanded: false, toggle: vi.fn(), retry: vi.fn(), ...over });
const obj = (kind: string, name: string, namespace = ''): RbacObject => ({ kind, namespace, name });
const access = (bindings: readonly AccountBinding[], over: Partial<Access> = {}): Access => ({ account: { namespace: 'team', name: 'runner' }, bindings, issues: [], watchRevision: '1:1', watchIncomplete: false, ...over });
const grant = (binding: RbacObject, role: RbacObject, via: RbacObject = obj('ServiceAccount', 'runner', 'team')): AccountBinding => ({ id: `${binding.kind}/${binding.namespace}/${binding.name}`, binding, role, via });
const ready = <T>(value: T): BackendRead<T> => ({ kind: 'ready', value });
const list = (section: OverviewSection): OverviewList => {
  if (section.kind !== 'list') throw new Error(`a ${section.kind}, not a list`);
  return section;
};
const words = (section: OverviewSection) => (section.kind === 'card' ? section.rows.map((row) => (row.value.kind === 'text' ? row.value.text : '')) : []);
const title = (row: OverviewList['rows'][number]) => (row.title.kind === 'text' || row.title.kind === 'ref' ? row.title.text : '');

describe('the Access card of a ServiceAccount', () => {
  it('says that it is reading, and never a count, before the backend has answered', () => {
    const section = accessSection({ kind: 'loading' }, state());
    expect(words(section)).toEqual(['Reading access']);
    expect(section).not.toHaveProperty('count');
  });

  it.each([
    ['denied', 'Not allowed to read access', false],
    ['sign-in', 'Sign in to read access', true],
    ['failed', "Couldn't read access", true],
    ['changed', 'The object changed', true],
    ['removed', 'The object was deleted', false],
  ] as const)('says a %s read in its own words, with a Retry only where asking again can help', (failure, said, retry) => {
    const section = accessSection({ kind: 'failed', failure }, state());
    expect(words(section)).toEqual([said]);
    expect(section.action?.label).toBe(retry ? 'Retry' : undefined);
  });

  it('lists each binding with the role it grants as a link, where it grants it and how it names the account, the account\'s own first', () => {
    const section = list(
      accessSection(
        ready(access([
          grant(obj('ClusterRoleBinding', 'everyone'), obj('ClusterRole', 'view'), obj('Group', 'system:serviceaccounts')),
          grant(obj('RoleBinding', 'reader', 'team'), obj('Role', 'pod-reader', 'team')),
          grant(obj('RoleBinding', 'sign', 'team'), obj('ClusterRole', 'edit'), obj('User', 'system:serviceaccount:team:runner')),
        ])),
        state(),
      ),
    );
    expect(section.count).toBe(3);
    expect(section.rows.map(title)).toEqual(['Role team/pod-reader', 'ClusterRole edit', 'ClusterRole view']);
    expect(section.rows.map((row) => row.detail)).toEqual(['Namespace team · names this account', 'Namespace team · as user system:serviceaccount:team:runner', 'Cluster-wide · as group system:serviceaccounts']);
    expect(section.rows[0]?.title).toEqual({ kind: 'ref', ref: { kind: 'Role', name: 'pod-reader', namespace: 'team' }, text: 'Role team/pod-reader' });
    expect(section.rows[0]?.meta).toEqual({ kind: 'ref', ref: { kind: 'RoleBinding', name: 'reader', namespace: 'team' }, text: 'RoleBinding team/reader' });
    expect(section.rows[2]?.meta).toEqual({ kind: 'ref', ref: { kind: 'ClusterRoleBinding', name: 'everyone' }, text: 'ClusterRoleBinding everyone' });
  });

  it('says that no binding names the account only of an answer that read everything', () => {
    expect(words(accessSection(ready(access([])), state()))).toEqual(['No binding names this account']);
    const partial = accessSection(ready(access([], { issues: [{ ...obj('RoleBinding', '', 'other'), reason: 'forbidden' }] })), state());
    expect(words(partial)).toEqual(['No binding found']);
    expect(partial).toMatchObject({ rows: [{ value: { tip: 'RoleBinding of other: access denied' } }] });
  });

  it('draws no count for an answer that could not read a part of the cluster, and says which part and why', () => {
    const section = list(accessSection(ready(access([grant(obj('ClusterRoleBinding', 'b'), obj('ClusterRole', 'view'))], { issues: [{ ...obj('RoleBinding', ''), reason: 'forbidden' }, { ...obj('ClusterRole', 'view'), reason: 'not-found' }] })), state()));
    expect(section.count).toBeNull();
    expect(section.rows.at(-1)).toMatchObject({ id: 'issues', detail: 'RoleBindings: access denied; ClusterRole view: not found' });
  });

  it('says that the answer is a snapshot when the connection does not deliver live updates or the watches do not cover the reads', () => {
    for (const [live, watchIncomplete] of [[false, false], [true, true]]) {
      expect(list(accessSection(ready(access([grant(obj('ClusterRoleBinding', 'b'), obj('ClusterRole', 'view'))], { watchIncomplete })), state({ live }))).rows.at(-1)).toMatchObject({ id: 'snapshot' });
    }

    expect(list(accessSection(ready(access([grant(obj('ClusterRoleBinding', 'b'), obj('ClusterRole', 'view'))])), state())).rows.map((row) => row.id)).not.toContain('snapshot');
  });

  it('shows the first rows and a View all for the rest, and the heading counts all', () => {
    const many = Array.from({ length: SHOWN + 3 }, (_, index) => grant(obj('ClusterRoleBinding', `b${String(index).padStart(2, '0')}`), obj('ClusterRole', `r${String(index).padStart(2, '0')}`)));
    const toggle = vi.fn();
    const folded = list(accessSection(ready(access(many)), state({ toggle })));
    expect(folded.rows).toHaveLength(SHOWN);
    expect(folded.count).toBe(SHOWN + 3);
    expect(folded.action?.label).toBe(`View all ${SHOWN + 3}`);
    folded.action?.onSelect();
    expect(toggle).toHaveBeenCalledOnce();
    expect(list(accessSection(ready(access(many)), state({ expanded: true }))).rows).toHaveLength(SHOWN + 3);
  });

  it('keeps the last answer beside a read that failed after it, and offers a Retry', () => {
    const retry = vi.fn();
    const section = list(accessSection({ kind: 'failed', failure: 'failed', value: access([grant(obj('ClusterRoleBinding', 'b'), obj('ClusterRole', 'view'))]) }, state({ retry })));
    expect(section.rows.map((row) => row.id)).toEqual(['ClusterRoleBinding//b', 'refresh']);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe('the Bound to card of a role', () => {
  const bound = (binding: RbacObject, subjects: BoundBinding['subjects'], cut = false): BoundBinding => ({ kind: binding.kind as BoundBinding['kind'], namespace: binding.namespace, name: binding.name, subjects, cut });
  const answer = (bindings: readonly BoundBinding[], over: Partial<RoleBindings> = {}): RoleBindings => ({ bindings, whole: true, ...over });

  it('lists a row for each subject of each binding: a ServiceAccount is a link, a User and a Group are names, and the binding is a link at the end', () => {
    const section = list(
      boundSection(ready(answer([bound(obj('RoleBinding', 'readers', 'team'), [obj('Group', 'devs'), obj('ServiceAccount', 'runner', 'ci'), obj('User', 'ada'), obj('ServiceAccount', 'local')])])), state()),
    );
    expect(section.count).toBe(4);
    expect(section.rows.map(title)).toEqual(['ServiceAccount team/local', 'ServiceAccount ci/runner', 'User ada', 'Group devs']);
    expect(section.rows[1]?.title).toMatchObject({ kind: 'ref', ref: { kind: 'ServiceAccount', name: 'runner', namespace: 'ci' } });
    expect(section.rows[0]?.title).toMatchObject({ kind: 'ref', ref: { kind: 'ServiceAccount', name: 'local', namespace: 'team' } });
    expect(section.rows[0]?.meta).toMatchObject({ kind: 'ref', ref: { kind: 'RoleBinding', name: 'readers', namespace: 'team' } });
    expect(section.rows[0]?.detail).toBe('Namespace team');
  });

  it('says a binding with no subjects has none, and that a binding may name more subjects than the host recorded', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'empty', 'team'), []), bound(obj('RoleBinding', 'crowd', 'team'), [obj('User', 'a')], true), bound(obj('RoleBinding', 'unrecorded', 'team'), [], true)])), state()));
    expect(section.rows.map(title)).toEqual(['No subjects', 'User a', 'More subjects may not be listed', 'Subjects are not recorded']);
    expect(section.count).toBeNull();
  });

  it('says that the host did not read everything when its answer is not whole, and draws no count for it', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'one', 'team'), [obj('User', 'a')])], { whole: false })), state()));
    expect(section.count).toBeNull();
    expect(section.rows.at(-1)).toMatchObject({ id: 'incomplete' });
  });

  it('says that the answer is a snapshot when the host does not keep it current', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'one', 'team'), [obj('User', 'a')])])), state({ live: false })));
    expect(section.rows.at(-1)).toMatchObject({ id: 'snapshot' });
  });

  it('says that nothing grants the role only of a whole answer', () => {
    expect(words(boundSection(ready(answer([])), state()))).toEqual(['No binding grants this role']);
    expect(words(boundSection(ready(answer([], { whole: false })), state()))).toEqual(['No binding found']);
  });

  it('is a clusterwide binding\'s subject said as cluster-wide', () => {
    const [row] = list(boundSection(ready(answer([bound(obj('ClusterRoleBinding', 'all'), [obj('Group', 'g')])])), state())).rows;
    expect(row?.detail).toBe('Cluster-wide');
  });

  it('says it is reading, and says a refusal in its words', () => {
    expect(words(boundSection({ kind: 'loading' }, state()))).toEqual(['Reading bindings']);
    expect(words(boundSection({ kind: 'failed', failure: 'denied' }, state()))).toEqual(['Not allowed to read bindings']);
  });
});

describe('what could not be read, in words', () => {
  it.each([
    [{ ...obj('RoleBinding', ''), reason: 'forbidden' }, 'RoleBindings: access denied'],
    [{ ...obj('RoleBinding', '', 'team'), reason: 'limit' }, 'RoleBinding of team: read limit reached'],
    [{ ...obj('RoleBinding', 'x', 'team'), reason: 'scope-restricted' }, 'RoleBinding team/x: only some namespaces could be read'],
    [{ ...obj('ClusterRole', 'view'), reason: 'surprise' }, 'ClusterRole view: unavailable'],
  ])('%j', (issue, said) => {
    expect(issueWords(issue)).toBe(said);
  });
});
