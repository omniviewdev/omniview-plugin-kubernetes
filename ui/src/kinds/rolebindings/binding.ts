import type { Cell } from '@omniviewdev/kit';
import type { Value } from '@omniviewdev/runtime/ui/v2';


import type { Resolve } from '../definition';
import { none } from '../display';
import { isObject, objects, text } from '../object';

// What the list reads of a RoleBinding or a ClusterRoleBinding, which are the same shape: the role they bind (`roleRef`) and the names of the subjects they bind it to. Both kinds' `object.ts` read here, and
// both draw the Role cell with `roleCell`, so that the two lists cannot come to disagree about what a binding says.

/** The role a binding names: the kind (`Role` or `ClusterRole`) and the name. */
export type RoleRef = {
  readonly apiGroup: string | undefined;
  readonly kind: string;
  readonly name: string;
};

/** The `roleRef` of an object, kept only when it holds the kind and the name as texts; undefined otherwise. */
export function roleRefOf(value: unknown): RoleRef | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  const kind = text(value.kind);
  const name = text(value.name);
  return kind === undefined || name === undefined ? undefined : { apiGroup: text(value.apiGroup), kind, name };
}

/**
 * The `name` of each subject, once each, in order of first appearance (the mock's `subject.name` over `subjects`: a ServiceAccount's namespace is not part of it). The API sends `"subjects": null` for a
 * binding without subjects, and may omit it: both are no subject. A value that is neither a list nor absent says nothing (undefined). A subject that has no name is skipped.
 */
export function subjectNamesOf(value: unknown): readonly string[] | undefined {
  if (value === undefined || value === null) {
    return [];
  }

  const subjects = objects(value);
  return subjects === undefined ? undefined : [...new Set(subjects.flatMap((subject) => text(subject.name) ?? []))];
}

/**
 * The Role cell as the mock draws it (`displayCell`, `'reference'`): a role of the kind the binding implies (`implied`: a RoleBinding's `Role`, a ClusterRoleBinding's `ClusterRole`) is the name alone, with
 * `Kind/name` in the tip; any other kind is `Kind/name` with no tip. A binding that names no role is a dash.
 */
export function roleCell(role: RoleRef | undefined, implied: 'Role' | 'ClusterRole', resolve: Resolve | undefined, namespace?: string): Cell {
  if (role === undefined) {
    return none('The binding names no role.');
  }

  const whole = `${role.kind}/${role.name}`;
  const label = role.kind === implied ? { text: role.name, tip: whole } : { text: whole };
  if (role.name && role.apiGroup === 'rbac.authorization.k8s.io') {
    const ref = role.kind === 'ClusterRole' ? { kind: role.kind, name: role.name } : role.kind === 'Role' && namespace ? { kind: role.kind, name: role.name, namespace } : undefined;
    const to = ref === undefined ? undefined : resolve?.(ref);
    if (ref !== undefined) return { kind: 'ref', ...label, ...(to === undefined ? {} : { to }) };
  }
  return { kind: 'text', ...label };
}

type TaggedMap = Extract<Value, { kind: 'map' }>;
type TaggedList = Extract<Value, { kind: 'list' }>;

function roleRefText(ref: Value | undefined, member: 'kind' | 'name'): string | undefined | null {
  if (ref === undefined || ref.kind === 'null') return undefined;
  if (ref.kind !== 'map') return null;
  const value = ref.value[member];
  if (value === undefined || value.kind === 'null') return undefined;
  return value.kind === 'string' ? value.value || undefined : null;
}

const SUBJECT_FLAGS = { User: 1, Group: 2, ServiceAccount: 4 } as const;
const UNKNOWN_SUBJECT = 8;
const subjectMasks = new WeakMap<TaggedList, number>();

// All three facets need only subject kinds. Read their shared input once, after the coverage fence.
function subjectMask(subjects: TaggedList): number {
  const cached = subjectMasks.get(subjects);
  if (cached !== undefined) return cached;

  let mask = 0;
  for (const subject of subjects.value) {
    const kind = subject.kind === 'map' ? subject.value.kind : undefined;
    mask |= kind?.kind === 'string' && Object.hasOwn(SUBJECT_FLAGS, kind.value)
      ? SUBJECT_FLAGS[kind.value as keyof typeof SUBJECT_FLAGS]
      : UNKNOWN_SUBJECT;
  }
  subjectMasks.set(subjects, mask);
  return mask;
}

const subjectFilters = ([
  { id: 'user-subjects', label: 'User subjects', member: 'User', visual: { icon: 'circle', tone: 'blue' } },
  { id: 'group-subjects', label: 'Group subjects', member: 'Group', visual: { icon: 'layers', tone: 'teal' } },
  { id: 'service-account-subjects', label: 'ServiceAccount subjects', member: 'ServiceAccount', visual: { icon: 'key-round', tone: 'orange' } },
] as const).map(({ member, ...field }) => ({
  ...field,
  description: `Match whether this binding includes a ${member} subject.`,
  kind: 'choice' as const,
  options: [
    { value: 'present', label: 'Present' },
    { value: 'absent', label: 'Absent' },
  ],
  paths: ['/subjects/*/kind'],
  read(_row: unknown, { value: { subjects } }: TaggedMap) {
    if (subjects === undefined || subjects.kind === 'null') return 'absent';
    if (subjects.kind !== 'list') return null;
    const mask = subjectMask(subjects);
    if ((mask & SUBJECT_FLAGS[member]) !== 0) return 'present';
    return (mask & UNKNOWN_SUBJECT) !== 0 ? null : 'absent';
  },
}));

const clusterRoleChoice = { value: 'ClusterRole', label: 'ClusterRole' } as const;

export function bindingFilterFields(namespaced: boolean) {
  return [
    {
      id: 'role-kind',
      label: 'Role reference kind',
      visual: { icon: 'shield', tone: 'blue' },
      description: namespaced
        ? 'Role and ClusterRole references both grant access only within the binding namespace.'
        : 'A cluster-wide binding references a ClusterRole.',
      kind: 'choice',
      options: namespaced ? [{ value: 'Role', label: 'Role' }, clusterRoleChoice] : [clusterRoleChoice],
      paths: ['/roleRef/kind'],
      read(_row: unknown, { value }: TaggedMap) {
        const kind = roleRefText(value.roleRef, 'kind');
        if (kind === null || kind === 'ClusterRole' || (namespaced && kind === 'Role')) return kind;
        return undefined;
      },
    },
    {
      id: 'role-name',
      label: 'Role reference name',
      visual: { icon: 'whole-word', tone: 'purple' },
      description: 'Match the exact name in the role reference.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/roleRef/name'],
      read(_row: unknown, { value }: TaggedMap) {
        return roleRefText(value.roleRef, 'name');
      },
    },
    ...subjectFilters,
  ] as const;
}
