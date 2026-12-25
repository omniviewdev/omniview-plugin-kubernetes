import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, flagCell, namesCell, refCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { flowSchemaOverview } from './detail';
import { flowSchemaRecord, flowSchemaRow, flowSchemaRows, flowSchemaSearchText, type FlowSchemaRow } from './row';

// The FlowSchema definition, as the mock's `PRINTER.FlowSchema` has it and kubectl lists it: after the name, Priority level, Matching precedence, Distinguisher method, Missing PL and Age; Conditions and Rules in the chooser.

const identity = { group: 'flowcontrol.apiserver.k8s.io', version: 'v1', resource: 'flowschemas' } as const;

export const flowSchemaDefinition: KindDefinition<FlowSchemaRow> = {
  identity,
  type: typeOf(identity),
  kind: 'FlowSchema',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'FlowSchema', other: 'FlowSchemas' },
  page: 'flowschemas',
  tile: { icon: 'workflow', tone: 'blue' },
  model: { row: flowSchemaRow, rows: flowSchemaRows, searchText: flowSchemaSearchText, record: flowSchemaRecord },
  reads: ['/spec/priorityLevelConfiguration/name', '/spec/matchingPrecedence', '/spec/distinguisherMethod/type', '/spec/rules', '/status/conditions/*/type', '/status/conditions/*/status'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('priorityLevel', 'Priority level', 'flex', 120, 'left', 'text'),
    column('precedence', 'Matching precedence', 'fixed', 152, 'right', 'number'),
    column('distinguisher', 'Distinguisher method', 'fixed', 152, 'left', 'text'),
    column('missingLevel', 'Missing PL', 'fixed', 96, 'left', 'text'),
    column('conditions', 'Conditions', 'flex', 120, 'left', 'text', { defaultHidden: true }),
    column('rules', 'Rules', 'fixed', 64, 'right', 'number', { defaultHidden: true }),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(flowSchemaRecord, [
      {
        id: 'priority-level',
        label: 'Priority level',
        visual: { icon: 'list-filter', tone: 'blue' },
        description: 'Match the exact name of the priority level the FlowSchema uses.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/spec/priorityLevelConfiguration/name'],
        read: ({ priorityLevel }) => priorityLevel,
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    {
      id: 'priorityLevel',
      sortValue: (row) => row.priorityLevel,
      display: ({ priorityLevel }, resolve) => refCell(priorityLevel === undefined ? undefined : { kind: 'PriorityLevelConfiguration', name: priorityLevel }, priorityLevel, 'The FlowSchema names no priority level.', resolve),
    },
    { id: 'precedence', sortValue: (row) => row.precedence, display: ({ precedence }) => countCell(precedence, 'The FlowSchema states no precedence.') },
    { id: 'distinguisher', sortValue: (row) => row.distinguisher, display: ({ distinguisher }) => textCell(distinguisher, 'The FlowSchema has no distinguisher method.') },
    { id: 'missingLevel', sortValue: (row) => (row.missingLevel === undefined ? undefined : row.missingLevel ? 'Yes' : 'No'), display: ({ missingLevel }) => flagCell(missingLevel, 'The server has not said whether the priority level exists.') },
    { id: 'conditions', sortValue: (row) => row.conditions?.join(', '), display: ({ conditions }) => namesCell(conditions, 3, 'The FlowSchema reports no conditions.') },
    { id: 'rules', sortValue: (row) => row.rules, display: ({ rules }) => countCell(rules, 'The FlowSchema has no rules.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The FlowSchema has no creation time.') },
  ],
  detail: {
    page: 'flowschema',
    identity: ['name'],
    overview: flowSchemaOverview,
    hostDelete: true,
  },
};
