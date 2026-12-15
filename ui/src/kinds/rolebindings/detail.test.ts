import { describe, expect, it } from 'vitest';

import { clusterRoleBindingDefinition } from '../clusterrolebindings/definition';
import { rowOf, rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { roleBindingDefinition } from './definition';
import { bindingOverview } from './detail';

const roleBinding = (object: unknown) => bindingOverview(true)(hostRecord(object, undefined, roleBindingDefinition.type));
const clusterBinding = (object: unknown) => bindingOverview(false)(hostRecord(object, undefined, clusterRoleBindingDefinition.type));
const metadata = { name: 'readers', namespace: 'team', creationTimestamp: '2026-11-17T20:00:00Z', labels: { team: 'infra' } };
const rbac = 'rbac.authorization.k8s.io';
const subjectRows = (overview: ReturnType<typeof roleBinding>) => {
  const section = overview.sections?.find((candidate) => candidate.id === 'subjects');
  return section?.kind === 'list' ? section.rows : [];
};

describe('the page of a RoleBinding', () => {
  const binding = {
    metadata,
    roleRef: { apiGroup: rbac, kind: 'Role', name: 'pod-reader' },
    subjects: [{ kind: 'ServiceAccount', name: 'runner', namespace: 'ci' }, { kind: 'User', name: 'ada', apiGroup: rbac }, { kind: 'Group', name: 'devs', apiGroup: rbac }, { kind: 'ServiceAccount', name: 'local' }],
  };

  it('says the role it grants as a link to a Role of its own namespace, and where it grants it', () => {
    const overview = roleBinding(binding);
    expect(rowsOf(overview).map(([label, text]) => `${label}: ${text}`).slice(0, 2)).toEqual(['Role: Role pod-reader', 'Grants in: Namespace team']);
    expect(overview.details[0]?.value).toEqual({ kind: 'ref', ref: { kind: 'Role', name: 'pod-reader', namespace: 'team' }, text: 'Role pod-reader' });
  });

  it('links a ClusterRole by its name alone, and says that its rules apply in the namespace of the binding only', () => {
    const overview = roleBinding({ ...binding, roleRef: { apiGroup: rbac, kind: 'ClusterRole', name: 'view' } });
    expect(overview.details[0]?.value).toEqual({ kind: 'ref', ref: { kind: 'ClusterRole', name: 'view' }, text: 'ClusterRole view' });
    expect(overview.details[1]).toMatchObject({ label: 'Grants in', value: { tip: expect.stringContaining('only in this namespace') } });
  });

  it('does not link a role of another API group or a kind it has no page for: it says its words', () => {
    expect(roleBinding({ ...binding, roleRef: { apiGroup: 'other.io', kind: 'Role', name: 'x' } }).details[0]?.value).toEqual({ kind: 'text', text: 'Role x' });
    expect(roleBinding({ ...binding, roleRef: { apiGroup: rbac, kind: 'Mystery', name: 'x' } }).details[0]?.value).toEqual({ kind: 'text', text: 'Mystery x' });
  });

  it('lists each subject: a ServiceAccount is a link to the account in its namespace (the binding\'s when it names none), a User or a Group is its name', () => {
    const rows = subjectRows(roleBinding(binding));
    expect(rows.map((row) => (row.title.kind === 'ref' ? row.title.ref : row.title.kind === 'text' ? row.title.text : ''))).toEqual([
      { kind: 'ServiceAccount', name: 'runner', namespace: 'ci' },
      'ada',
      'devs',
      { kind: 'ServiceAccount', name: 'local', namespace: 'team' },
    ]);
    expect(rows.map((row) => row.detail)).toEqual(['ServiceAccount', 'User', 'Group', 'ServiceAccount']);
  });

  it('says nothing it was not told: no role, no subjects field and no namespace are no rows', () => {
    const overview = roleBinding({ metadata: { name: 'bare' } });
    expect(rowOf(overview, 'Role')).toBeUndefined();
    expect(rowOf(overview, 'Grants in')).toBeUndefined();
    expect(overview.sections).toEqual([]);
  });

  it('says a binding that binds nobody has no subjects (an empty list, null, or none: the API sends any), and draws no list', () => {
    const { subjects: _listed, ...omitted } = binding;
    for (const object of [{ ...binding, subjects: [] }, { ...binding, subjects: null }, omitted]) {
      const overview = roleBinding(object);
      expect(rowOf(overview, 'Subjects'), JSON.stringify(object.subjects)).toBe('None');
      expect(overview.sections).toEqual([]);
    }

    expect(rowOf(roleBinding(binding), 'Subjects')).toBeUndefined();
    expect(rowOf(roleBinding({ ...binding, subjects: 'x' }), 'Subjects')).toBeUndefined();
  });

  it('skips a subject without a kind or a name and keeps the rest', () => {
    expect(subjectRows(roleBinding({ ...binding, subjects: [{ kind: 'User' }, { name: 'x' }, 'x', { kind: 'User', name: 'ok' }] })).map((row) => row.detail)).toEqual(['User']);
  });

  it('keeps the labels of the binding', () => {
    expect(roleBinding(binding).labels.map((tag) => tag.key)).toEqual(['team']);
  });
});

describe('the page of a ClusterRoleBinding', () => {
  it('grants in every namespace and the cluster, and links its ClusterRole', () => {
    const overview = clusterBinding({ metadata: { name: 'admins' }, roleRef: { apiGroup: rbac, kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'Group', name: 'system:masters' }] });
    expect(rowOf(overview, 'Grants in')).toBe('Every namespace and the cluster');
    expect(overview.details[0]?.value).toEqual({ kind: 'ref', ref: { kind: 'ClusterRole', name: 'cluster-admin' }, text: 'ClusterRole cluster-admin' });
    expect(subjectRows(overview).map((row) => row.detail)).toEqual(['Group']);
  });

  it('links a ServiceAccount subject by the namespace the subject names', () => {
    const [row] = subjectRows(clusterBinding({ metadata: { name: 'b' }, subjects: [{ kind: 'ServiceAccount', name: 'a', namespace: 'kube-system' }] }));
    expect(row?.title).toMatchObject({ kind: 'ref', ref: { kind: 'ServiceAccount', name: 'a', namespace: 'kube-system' } });
  });
});
