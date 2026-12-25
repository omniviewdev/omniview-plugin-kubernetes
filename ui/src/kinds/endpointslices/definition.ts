import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, namesCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { endpointSliceOverview } from './detail';
import {
  endpointSliceRecord,
  endpointSliceRow,
  endpointSliceRows,
  endpointSliceSearchText,
  type EndpointSliceRow,
} from './row';

// The EndpointSlice definition, as the mock's `PRINTER.EndpointSlice` has it (MOCK k8s-resource-definitions.js:784-787; ch17 K60.3): after the name, Address type, Ports, Endpoints and Age. The wide set
// (Service) and the Columns chooser's (Namespace, Ready, Endpoint count) wait for the list page to have them. An EndpointSlice has no state word (the mock's list does not read readiness), so it shows
// none. Its name is generated, so the list keeps the end whole when it cuts it (the mock's GENERATED_KINDS).

const identity = { group: 'discovery.k8s.io', version: 'v1', resource: 'endpointslices' } as const;

export const endpointSliceDefinition: KindDefinition<EndpointSliceRow> = {
  identity,
  type: typeOf(identity),
  kind: 'EndpointSlice',
  shortNames: [],
  namespaced: true,
  nouns: { one: 'EndpointSlice', other: 'EndpointSlices' },
  page: 'endpointslices',
  tile: { icon: 'split', tone: 'blue' },
  model: { row: endpointSliceRow, rows: endpointSliceRows, searchText: endpointSliceSearchText, record: endpointSliceRecord },
  reads: ['/addressType', '/ports/*/port', '/ports/*/protocol', '/endpoints/*/addresses'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('addressType', 'Address type', 'flex', 72, 'left', 'text'),
    column('ports', 'Ports', 'flex', 72, 'left', 'text'),
    column('endpoints', 'Endpoints', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: (row) => row.nameTail },
    filters: resourceFilters(endpointSliceRecord, [
      {
        id: 'address-type',
        label: 'Address type',
        visual: { icon: 'split', tone: 'blue' },
        description: 'Match the address type declared by the EndpointSlice.',
        kind: 'choice',
        options: [
          { value: 'IPv4', label: 'IPv4' },
          { value: 'IPv6', label: 'IPv6' },
          { value: 'FQDN', label: 'FQDN' },
        ],
        paths: ['/addressType'],
        read: ({ addressType }) => addressType,
      },
    ]),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'addressType',
      sortValue: (row) => row.addressType,
      display: ({ addressType }) => textCell(addressType, 'The slice states no address type.'),
    },
    // Every port, joined by a comma and a space, in the code face (the mock's `Cell.mono(value.join(', '))`); the column cuts what does not fit.
    {
      id: 'ports',
      sortValue: (row) => row.ports?.join(', '),
      display: ({ ports }) => namesCell(ports, Infinity, 'The slice has no ports.', true),
    },
    // The first two addresses and the number of the rest, in the code face, as the mock's `addresses` cell; the whole list is the tip.
    {
      id: 'endpoints',
      sortValue: (row) => row.endpoints?.join(', '),
      display: ({ endpoints }) => namesCell(endpoints, 2, 'The slice has no endpoints.', true),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The slice has no creation time.'),
    },
  ],
  detail: {
    page: 'endpointslice',
    identity: ['namespace', 'name'],
    overview: endpointSliceOverview,
    hostDelete: true,
  },
};
