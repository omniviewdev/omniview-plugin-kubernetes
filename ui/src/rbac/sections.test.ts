import type { DetailListSection, DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it, vi } from 'vitest';


import type { Access, AccountBinding, BackendRead, RbacObject } from './accessRead';
import type { BoundBinding, RoleBindings } from './boundTo';
import { accessSection, boundSection, issueWords, SHOWN, type SectionState } from './sections';

const state = (over: Partial<SectionState> = {}): SectionState => ({ live: true, expanded: false, toggle: vi.fn(), retry: vi.fn(), ...over });
const obj = (kind: string, name: string, namespace = ''): RbacObject => ({ kind, namespace, name });
const access = (bindings: readonly AccountBinding[], over: Partial<Access> = {}): Access => ({ account: { namespace: 'team', name: 'runner' }, bindings, issues: [], followsAll: true, ...over });
const grant = (binding: RbacObject, role: RbacObject, via: RbacObject = obj('ServiceAccount', 'runner', 'team')): AccountBinding => ({ id: `${binding.kind}/${binding.namespace}/${binding.name}`, binding, role, via });
const ready = <T>(value: T): BackendRead<T> => ({ kind: 'ready', value });
const list = (section: DetailSection): DetailListSection => {
  if (section.kind !== 'list') throw new Error(`a ${section.kind}, not a list`);
  return section;
};
const words = (section: DetailSection) => (section.kind === 'kv' ? section.rows.map((row) => (row.cell.kind === 'text' ? row.cell.text : '')) : []);
const title = (row: DetailListSection['rows'][number]) => (row.title.kind === 'text' || row.title.kind === 'ref' ? row.title.text : '');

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
    // The test's page has no resolver: a name is text and goes nowhere.
    expect(section.rows[0]?.title).toEqual({ kind: 'ref', text: 'Role team/pod-reader' });
    expect(section.rows[0]?.meta).toEqual({ kind: 'ref', text: 'RoleBinding team/reader' });
    expect(section.rows[2]?.meta).toEqual({ kind: 'ref', text: 'ClusterRoleBinding everyone' });
  });

  it('links a role and its binding to their pages where the plugin has one', () => {
    const resolve = ({ kind, name, namespace }: RbacObject) => ({ page: kind.toLowerCase(), params: { namespace: namespace ?? '', name } });
    const section = list(accessSection(ready(access([grant(obj('RoleBinding', 'reader', 'team'), obj('Role', 'pod-reader', 'team'))])), state({ resolve })));
    expect(section.rows[0]?.title).toEqual({ kind: 'ref', text: 'Role team/pod-reader', to: { page: 'role', params: { namespace: 'team', name: 'pod-reader' } } });
    expect(section.rows[0]?.meta).toEqual({ kind: 'ref', text: 'RoleBinding team/reader', to: { page: 'rolebinding', params: { namespace: 'team', name: 'reader' } } });
  });

  it('says that no binding names the account only of an answer that read everything', () => {
    expect(words(accessSection(ready(access([])), state()))).toEqual(['No binding names this account']);
    const partial = accessSection(ready(access([], { issues: [{ ...obj('RoleBinding', '', 'other'), reason: 'forbidden' }] })), state());
    expect(words(partial)).toEqual(['No binding found']);
    expect(partial).toMatchObject({ rows: [{ cell: { tip: 'RoleBinding of other: access denied' } }] });
  });

  it('draws no count for an answer that could not read a part of the cluster, and says which part and why', () => {
    const section = list(accessSection(ready(access([grant(obj('ClusterRoleBinding', 'b'), obj('ClusterRole', 'view'))], { issues: [{ ...obj('RoleBinding', ''), reason: 'forbidden' }, { ...obj('ClusterRole', 'view'), reason: 'not-found' }] })), state()));
    expect(section.count).toBeUndefined();
    expect(section.rows[0]).toMatchObject({ id: 'issues', detail: 'RoleBindings: access denied; ClusterRole view: not found' });
  });

  it('keeps the snapshot note and the failed re-read beside an empty conclusion', () => {
    const none = access([]);
    expect(list(accessSection(ready(none), state({ live: false }))).rows.map((row) => row.id)).toEqual(['none', 'snapshot']);
    const failed: BackendRead<Access> = { kind: 'failed', failure: 'failed', value: none };
    expect(list(accessSection(failed, state())).rows.map((row) => row.id)).toEqual(['none', 'refresh']);
    expect(list(accessSection(failed, state({ live: false }))).rows.map((row) => row.id)).toEqual(['none', 'snapshot', 'refresh']);
    // With nothing to add the card is the one sentence it was.
    expect(accessSection(ready(none), state()).kind).toBe('kv');
  });

  it('says that the answer is a snapshot when the host does not keep it current', () => {
    expect(list(accessSection(ready(access([grant(obj('ClusterRoleBinding', 'b'), obj('ClusterRole', 'view'))])), state({ live: false }))).rows[0]).toMatchObject({ id: 'snapshot' });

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
    expect(section.rows.map((row) => row.id)).toEqual(['refresh', 'ClusterRoleBinding//b']);
    section.action?.onSelect();
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe('the Bound to card of a role', () => {
  const bound = (binding: RbacObject, subjects: BoundBinding['subjects'], cut = false, count: number | undefined = cut ? undefined : subjects.length): BoundBinding => ({ kind: binding.kind as BoundBinding['kind'], namespace: binding.namespace, name: binding.name, subjects, cut, count });
  const answer = (bindings: readonly BoundBinding[], over: Partial<RoleBindings> = {}): RoleBindings => ({ bindings, whole: true, ...over });

  it('lists a row for each subject of each binding: a ServiceAccount is a link, a User and a Group are names, and the binding is a link at the end', () => {
    const section = list(
      boundSection(ready(answer([bound(obj('RoleBinding', 'readers', 'team'), [obj('Group', 'devs'), obj('ServiceAccount', 'runner', 'ci'), obj('User', 'ada'), obj('ServiceAccount', 'local')])])), state()),
    );
    expect(section.count).toBe(4);
    expect(section.rows.map(title)).toEqual(['ServiceAccount team/local', 'ServiceAccount ci/runner', 'User ada', 'Group devs']);
    expect(section.rows[1]?.title).toEqual({ kind: 'ref', text: 'ServiceAccount ci/runner' });
    expect(section.rows[0]?.title).toEqual({ kind: 'ref', text: 'ServiceAccount team/local' });
    expect(section.rows[2]?.title).toEqual({ kind: 'text', text: 'User ada' });
    expect(section.rows[0]?.meta).toEqual({ kind: 'ref', text: 'RoleBinding team/readers' });
    expect(section.rows[0]?.detail).toBe('Namespace team');
  });

  it('says a binding with no subjects has none, and that a binding may name more subjects than the host recorded, in one warning that is no item', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'empty', 'team'), []), bound(obj('RoleBinding', 'crowd', 'team'), [obj('User', 'a')], true), bound(obj('RoleBinding', 'unrecorded', 'team'), [], true)])), state()));
    expect(section.rows.map(title)).toEqual(['Some subjects are not listed', 'No subjects', 'User a']);
    expect(section.rows[0]?.detail).toContain('team/crowd: more than listed; team/unrecorded: more than listed');
    expect(section.count).toBeUndefined();
  });

  it('says how many subjects are not listed when the plugin counted them', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'crowd', 'team'), [obj('User', 'a')], true, 40)])), state()));
    expect(section.rows[0]?.detail).toContain('team/crowd: 39 more');
  });

  it('keeps the warning of a cut visible when the list is collapsed, counts it as no item and numbers no action of an answer that is not whole', () => {
    const subjects = Array.from({ length: 64 }, (_, index) => obj('User', `u${String(index)}`));
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'crowd', 'team'), subjects, true, 80)])), state()));

    expect(section.rows).toHaveLength(SHOWN + 1);
    expect(section.rows[0]).toMatchObject({ id: 'cut' });
    expect(section.action?.label).toBe('View all');
    expect(section.count).toBeUndefined();

    const expanded = list(boundSection(ready(answer([bound(obj('RoleBinding', 'crowd', 'team'), subjects, true, 80)])), state({ expanded: true })));
    expect(expanded.rows).toHaveLength(65);
    expect(expanded.rows[0]).toMatchObject({ id: 'cut' });
  });

  it('keeps its warnings in view when more subjects are expanded than the host keeps: they come first, and the rows past the bound are said, not promised', () => {
    const subjects = Array.from({ length: 250 }, (_, index) => obj('User', `u${String(index).padStart(3, '0')}`));
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'crowd', 'team'), subjects, true, 300)], { whole: false })), state({ expanded: true })));
    expect(section.rows.length).toBeLessThanOrEqual(200);
    expect(section.rows.slice(0, 2).map((row) => row.id)).toEqual(['incomplete', 'cut']);
    expect(section.rows.at(-1)).toMatchObject({ id: 'cap', title: { text: expect.stringMatching(/^Showing \d+ of at least 250$/u) } });
    const folded = list(boundSection(ready(answer([bound(obj('RoleBinding', 'crowd', 'team'), subjects, true, 300)], { whole: false })), state()));
    expect(folded.action?.label).toMatch(/^View first \d+$/u);
  });

  it('is not "no binding found" for a binding whose every subject is cut: it is a binding, and the warning says what is missing', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'hidden', 'team'), [], true, 3)])), state()));

    expect(section.rows.map((row) => row.id)).toEqual(['cut']);
    expect(section.rows.map(title)).not.toContain('No binding found in what was read');
    expect(section.rows[0]?.detail).toContain('team/hidden: 3 more');
    expect(section.count).toBeUndefined();
  });

  it('numbers the action of a whole answer, and counts the items only', () => {
    const subjects = Array.from({ length: 12 }, (_, index) => obj('User', `u${String(index)}`));
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'many', 'team'), subjects)])), state()));

    expect(section.action?.label).toBe('View all 12');
    expect(section.count).toBe(12);
  });

  it('keeps what is not whole in view when nothing was found: the coverage is a row beside the qualified conclusion', () => {
    const none = list(boundSection(ready(answer([], { whole: false })), state()));
    expect(none.rows.map((row) => row.id)).toEqual(['none', 'incomplete']);
    expect(title(none.rows[0] as DetailListSection['rows'][number])).toBe('No binding found in what was read');
    expect(none.count).toBeUndefined();
  });

  it('keeps the last answer beside a refresh that failed, with a note and Retry', () => {
    const last = answer([bound(obj('RoleBinding', 'one', 'team'), [obj('User', 'a')])]);
    const section = list(boundSection({ kind: 'failed', failure: 'failed', value: last }, state()));

    expect(section.rows.map(title)).toContain('User a');
    expect(section.rows.map((row) => row.id)).toContain('refresh');
    expect(section.action?.label).toBe('Retry');
  });

  it('says a graph answer that is not available in neutral words, with Retry, and never says the role was deleted', () => {
    const section = boundSection({ kind: 'failed', failure: 'unavailable' }, state());

    expect(words(section)[0]).toBe('The bindings are not available');
    expect(section.kind === 'kv' ? section.action?.label : undefined).toBe('Retry');
  });

  it('says that the host did not read everything when its answer is not whole, and draws no count for it', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'one', 'team'), [obj('User', 'a')])], { whole: false })), state()));
    expect(section.count).toBeUndefined();
    expect(section.rows[0]).toMatchObject({ id: 'incomplete' });
  });

  it('says nothing about live following: the page is a snapshot and offers its Refresh', () => {
    const section = list(boundSection(ready(answer([bound(obj('RoleBinding', 'one', 'team'), [obj('User', 'a')])])), state({ live: false })));
    expect(section.rows.map((row) => row.id)).not.toContain('snapshot');
  });

  it('says that nothing grants the role only of a whole answer', () => {
    expect(words(boundSection(ready(answer([])), state()))).toEqual(['No binding grants this role']);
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
