import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, mono, none, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { leaseOverview } from './detail';
import { leaseRecord, leaseRow, leaseRows, leaseSearchText, type LeaseRow } from './row';

// The Lease definition, as the mock's `PRINTER.Lease` has it, with the columns the first UI showed: after the name, Holder, Renewed, Lease duration, Held since and Age; Transitions in the chooser.

const identity = { group: 'coordination.k8s.io', version: 'v1', resource: 'leases' } as const;

export const leaseDefinition: KindDefinition<LeaseRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Lease',
  shortNames: [],
  namespaced: true,
  nouns: { one: 'Lease', other: 'Leases' },
  page: 'leases',
  tile: { icon: 'hourglass', tone: 'blue' },
  model: { row: leaseRow, rows: leaseRows, searchText: leaseSearchText, record: leaseRecord },
  reads: ['/spec'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // A set width: left to take what is left the holder shrinks to its header.
    column('holder', 'Holder', 'fixed', 200, 'left', 'text'),
    column('renewed', 'Renewed', 'fixed', 80, 'left', 'time'),
    column('duration', 'Lease duration', 'fixed', 112, 'right', 'number'),
    column('transitions', 'Transitions', 'fixed', 96, 'right', 'number', { defaultHidden: true }),
    column('acquired', 'Held since', 'fixed', 88, 'left', 'time'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(leaseRecord, [
      {
        id: 'holder',
        label: 'Holder',
        visual: { icon: 'hourglass', tone: 'blue' },
        description: 'Match the exact identity that holds the Lease.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/spec/holderIdentity'],
        read: ({ holder }) => holder,
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'holder', sortValue: (row) => row.holder, display: ({ holder }) => textCell(holder, 'Nobody holds the Lease.') },
    { id: 'renewed', sortValue: (row) => row.renewedAt, display: ({ renewedAt }) => ageCell(renewedAt, 'The Lease states no renewal.') },
    { id: 'duration', sortValue: (row) => row.duration, display: ({ duration }) => (duration === undefined ? none('The Lease states no duration.') : mono(`${duration.toLocaleString('en-US')}s`)) },
    { id: 'transitions', sortValue: (row) => row.transitions, display: ({ transitions }) => countCell(transitions, 'The Lease states no transitions.') },
    { id: 'acquired', sortValue: (row) => row.acquiredAt, display: ({ acquiredAt }) => ageCell(acquiredAt, 'The Lease states no time it was taken.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The Lease has no creation time.') },
  ],
  detail: {
    page: 'lease',
    identity: ['namespace', 'name'],
    overview: leaseOverview,
    hostDelete: true,
  },
};
