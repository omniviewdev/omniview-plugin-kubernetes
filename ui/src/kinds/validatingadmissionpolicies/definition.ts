import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, namesCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { validatingAdmissionPolicyOverview } from './detail';
import {
  validatingAdmissionPolicyRecord,
  validatingAdmissionPolicyRow,
  validatingAdmissionPolicyRows,
  validatingAdmissionPolicySearchText,
  type ValidatingAdmissionPolicyRow,
} from './row';

// The ValidatingAdmissionPolicy definition, as the mock's `PRINTER.ValidatingAdmissionPolicy` has it, with the columns the first UI showed: after the name, Validations, Param kind, Failure policy, Match constraints and Age.

const identity = { group: 'admissionregistration.k8s.io', version: 'v1', resource: 'validatingadmissionpolicies' } as const;

export const validatingAdmissionPolicyDefinition: KindDefinition<ValidatingAdmissionPolicyRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ValidatingAdmissionPolicy',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'ValidatingAdmissionPolicy', other: 'ValidatingAdmissionPolicies' },
  page: 'validatingadmissionpolicies',
  tile: { icon: 'scale', tone: 'blue' },
  model: { row: validatingAdmissionPolicyRow, rows: validatingAdmissionPolicyRows, searchText: validatingAdmissionPolicySearchText, record: validatingAdmissionPolicyRecord },
  reads: ['/spec/paramKind', '/spec/failurePolicy', '/spec/validations/*/expression', '/spec/validations/*/message', '/spec/matchConstraints/resourceRules'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('validations', 'Validations', 'fixed', 96, 'right', 'number'),
    column('paramKind', 'Param kind', 'flex', 112, 'left', 'text'),
    column('failurePolicy', 'Failure policy', 'fixed', 112, 'left', 'text'),
    column('matches', 'Match constraints', 'flex', 144, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters<ValidatingAdmissionPolicyRow>(validatingAdmissionPolicyRecord, []),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'validations', sortValue: (row) => row.validations, display: ({ validations }) => countCell(validations, 'The policy cannot be read.') },
    { id: 'paramKind', sortValue: (row) => row.paramKind, display: ({ paramKind }) => textCell(paramKind, 'The policy takes no parameters.') },
    { id: 'failurePolicy', sortValue: (row) => row.failurePolicy, display: ({ failurePolicy }) => textCell(failurePolicy, 'The policy states no failure policy.') },
    { id: 'matches', sortValue: (row) => row.matches?.join(', '), display: ({ matches }) => namesCell(matches, 2, 'The policy states no resource rules.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The ValidatingAdmissionPolicy has no creation time.') },
  ],
  detail: {
    page: 'validatingadmissionpolicy',
    identity: ['name'],
    overview: validatingAdmissionPolicyOverview,
    hostDelete: true,
  },
};
