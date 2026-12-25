import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, mono, none, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { priorityLevelConfigurationOverview } from './detail';
import {
  priorityLevelConfigurationRecord,
  priorityLevelConfigurationRow,
  priorityLevelConfigurationRows,
  priorityLevelConfigurationSearchText,
  type PriorityLevelConfigurationRow,
} from './row';

// The PriorityLevelConfiguration definition, as the mock's `PRINTER.PriorityLevelConfiguration` has it, with the columns the first UI showed: after the name, Type, Shares, Exempt shares, Lendable, Borrowing limit,
// Limit response, Queues and Age; Hand size and Queue length limit in the chooser. The first UI's Assured shares is not a field of v1.

const identity = { group: 'flowcontrol.apiserver.k8s.io', version: 'v1', resource: 'prioritylevelconfigurations' } as const;

const percentCell = (value: number | undefined, reason: string) => (value === undefined ? none(reason) : mono(`${value}%`));

export const priorityLevelConfigurationDefinition: KindDefinition<PriorityLevelConfigurationRow> = {
  identity,
  type: typeOf(identity),
  kind: 'PriorityLevelConfiguration',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'PriorityLevelConfiguration', other: 'PriorityLevelConfigurations' },
  page: 'prioritylevelconfigurations',
  tile: { icon: 'list-filter', tone: 'blue' },
  model: { row: priorityLevelConfigurationRow, rows: priorityLevelConfigurationRows, searchText: priorityLevelConfigurationSearchText, record: priorityLevelConfigurationRecord },
  reads: ['/spec'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('type', 'Type', 'fixed', 80, 'left', 'text'),
    column('shares', 'Shares', 'fixed', 72, 'right', 'number'),
    column('exemptShares', 'Exempt shares', 'fixed', 112, 'right', 'number'),
    column('lendable', 'Lendable', 'fixed', 80, 'right', 'number'),
    column('borrowing', 'Borrowing limit', 'fixed', 120, 'right', 'number'),
    column('limitResponse', 'Limit response', 'fixed', 112, 'left', 'text'),
    column('queues', 'Queues', 'fixed', 72, 'right', 'number'),
    column('handSize', 'Hand size', 'fixed', 80, 'right', 'number', { defaultHidden: true }),
    column('queueLength', 'Queue length limit', 'fixed', 136, 'right', 'number', { defaultHidden: true }),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(priorityLevelConfigurationRecord, [
      {
        id: 'type',
        label: 'Type',
        visual: { icon: 'list-filter', tone: 'purple' },
        description: 'Match whether the level limits its requests.',
        kind: 'choice',
        options: [
          { value: 'Limited', label: 'Limited' },
          { value: 'Exempt', label: 'Exempt' },
        ],
        paths: ['/spec/type'],
        read: ({ type }) => type,
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'type', sortValue: (row) => row.type, display: ({ type }) => textCell(type, 'The level states no type.') },
    { id: 'shares', sortValue: (row) => row.shares, display: ({ shares }) => countCell(shares, 'The level states no shares of a limited level.') },
    { id: 'exemptShares', sortValue: (row) => row.exemptShares, display: ({ exemptShares }) => countCell(exemptShares, 'The level states no shares of an exempt level.') },
    { id: 'lendable', sortValue: (row) => row.lendable, display: ({ lendable }) => percentCell(lendable, 'The level states no lendable percentage.') },
    { id: 'borrowing', sortValue: (row) => row.borrowing, display: ({ borrowing }) => percentCell(borrowing, 'The level states no borrowing limit.') },
    { id: 'limitResponse', sortValue: (row) => row.limitResponse, display: ({ limitResponse }) => textCell(limitResponse, 'An exempt level limits nothing.') },
    { id: 'queues', sortValue: (row) => row.queues, display: ({ queues }) => countCell(queues, 'The level queues no requests.') },
    { id: 'handSize', sortValue: (row) => row.handSize, display: ({ handSize }) => countCell(handSize, 'The level queues no requests.') },
    { id: 'queueLength', sortValue: (row) => row.queueLength, display: ({ queueLength }) => countCell(queueLength, 'The level queues no requests.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The PriorityLevelConfiguration has no creation time.') },
  ],
  detail: {
    page: 'prioritylevelconfiguration',
    identity: ['name'],
    overview: priorityLevelConfigurationOverview,
    hostDelete: true,
  },
};
