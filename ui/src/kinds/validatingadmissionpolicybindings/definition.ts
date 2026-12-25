import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, namesCell, refCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { validatingAdmissionPolicyBindingOverview } from './detail';
import {
  validatingAdmissionPolicyBindingRecord,
  validatingAdmissionPolicyBindingRow,
  validatingAdmissionPolicyBindingRows,
  validatingAdmissionPolicyBindingSearchText,
  type ValidatingAdmissionPolicyBindingRow,
} from './row';

// The ValidatingAdmissionPolicyBinding definition, as the mock's `PRINTER.ValidatingAdmissionPolicyBinding` has it, with the columns the first UI showed: after the name, Policy, Param ref, Match resources, Actions and Age.

const identity = { group: 'admissionregistration.k8s.io', version: 'v1', resource: 'validatingadmissionpolicybindings' } as const;

export const validatingAdmissionPolicyBindingDefinition: KindDefinition<ValidatingAdmissionPolicyBindingRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ValidatingAdmissionPolicyBinding',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'ValidatingAdmissionPolicyBinding', other: 'ValidatingAdmissionPolicyBindings' },
  page: 'validatingadmissionpolicybindings',
  tile: { icon: 'git-compare', tone: 'blue' },
  model: {
    row: validatingAdmissionPolicyBindingRow,
    rows: validatingAdmissionPolicyBindingRows,
    searchText: validatingAdmissionPolicyBindingSearchText,
    record: validatingAdmissionPolicyBindingRecord,
  },
  reads: ['/spec/policyName', '/spec/paramRef', '/spec/validationActions', '/spec/matchResources'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('policy', 'Policy', 'flex', 144, 'left', 'text'),
    column('params', 'Param ref', 'flex', 112, 'left', 'text'),
    column('matches', 'Match resources', 'flex', 144, 'left', 'text'),
    column('actions', 'Actions', 'fixed', 112, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(validatingAdmissionPolicyBindingRecord, [
      {
        id: 'policy',
        label: 'Policy',
        visual: { icon: 'scale', tone: 'blue' },
        description: 'Match the exact name of the policy that is bound.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/spec/policyName'],
        read: ({ policy }) => policy,
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    {
      id: 'policy',
      sortValue: (row) => row.policy,
      display: ({ policy }, resolve) => refCell(policy === undefined ? undefined : { kind: 'ValidatingAdmissionPolicy', name: policy }, policy, 'The binding names no policy.', resolve),
    },
    { id: 'params', sortValue: (row) => row.params, display: ({ params }) => textCell(params, 'The binding names no parameters.') },
    { id: 'matches', sortValue: (row) => row.matches, display: ({ matches }) => textCell(matches, 'The binding narrows no resources.') },
    { id: 'actions', sortValue: (row) => row.actions?.join(', '), display: ({ actions }) => namesCell(actions, 3, 'The binding states no action.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The ValidatingAdmissionPolicyBinding has no creation time.') },
  ],
  detail: {
    page: 'validatingadmissionpolicybinding',
    identity: ['name'],
    overview: validatingAdmissionPolicyBindingOverview,
    hostDelete: true,
  },
};
