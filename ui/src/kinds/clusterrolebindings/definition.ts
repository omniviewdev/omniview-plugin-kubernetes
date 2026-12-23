import { GENERIC_TILE, column, typeOf, type KindDefinition } from '../definition';
import { ageCell, namesCell } from '../display';
import { resourceFilters } from '../resourceFilters';
import { bindingFilterFields, roleCell } from '../rolebindings/binding';
import { bindingOverview } from '../rolebindings/detail';

import {
  clusterRoleBindingRecord,
  clusterRoleBindingRow,
  clusterRoleBindingRows,
  clusterRoleBindingSearchText,
  type ClusterRoleBindingRow,
} from './row';

// The ClusterRoleBinding definition, as the mock's `PRINTER.ClusterRoleBinding` has it (MOCK k8s-resource-definitions.js:852-855 and the `'reference'` case of `displayCell`; ch17 K60.1 and K60.3): kubectl
// prints a name, the Role and an age, so the list gets Role, Subjects (the mock's `members`) and Age after the name. The mock's Users, Groups and Service accounts columns wait for the Columns chooser.

const identity = {
  group: 'rbac.authorization.k8s.io',
  version: 'v1',
  resource: 'clusterrolebindings',
} as const;

const UNREADABLE = "The binding's subjects could not be read.";

export const clusterRoleBindingDefinition: KindDefinition<ClusterRoleBindingRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ClusterRoleBinding',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'ClusterRoleBinding', other: 'ClusterRoleBindings' },
  page: 'clusterrolebindings',
  // The mock's glyph is two merging arrows (Lucide `merge`), which the kit's registry does not have yet: the generic tile stands for it.
  tile: GENERIC_TILE,
  model: {
    row: clusterRoleBindingRow,
    rows: clusterRoleBindingRows,
    searchText: clusterRoleBindingSearchText,
    record: clusterRoleBindingRecord,
  },
  reads: ['/roleRef', '/subjects/*/kind', '/subjects/*/name'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('role', 'Role', 'flex', 72, 'left', 'text'),
    column('subjects', 'Subjects', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(clusterRoleBindingRecord, bindingFilterFields(false), {
      primary: 'role-name',
    }),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    // A ClusterRole, which a ClusterRoleBinding implies, is the name with `ClusterRole/name` in the tip; any other kind is whole.
    {
      id: 'role',
      sortValue: ({ role }) => (role === undefined ? undefined : `${role.kind}/${role.name}`),
      display: ({ role }, resolve) => roleCell(role, 'ClusterRole', resolve),
    },
    // The first two names and the number of the rest, as the mock's `listText` with `max: 2`; the whole list is the tip.
    {
      id: 'subjects',
      sortValue: (row) => row.subjects?.join(', '),
      display: ({ subjects }) =>
        namesCell(
          subjects,
          2,
          subjects === undefined ? UNREADABLE : 'The binding has no subjects.',
        ),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The ClusterRoleBinding has no creation time.'),
    },
  ],
  // The page of one ClusterRoleBinding (`../rolebindings/detail.ts`), drawn by the generic detail page.
  detail: { page: 'clusterrolebinding', identity: ['name'], overview: bindingOverview(false) },
};
