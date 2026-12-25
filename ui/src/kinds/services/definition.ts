import { serviceTabs } from '@omniviewdev/kubernetes-extension-points';

import { useRowCapabilities } from '../../extensions/capabilities';
import { serviceMenu, servicePlacement } from '../../extensions/details';
import { rowMenu } from '../../extensions/row';
import { serviceSessions } from '../../forward/service';
import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, namesCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { serviceOverview } from './detail';
import {
  serviceRecord,
  serviceRow,
  serviceRows,
  serviceSearchText,
  type ServiceRow,
} from './row';
import { useServiceSections } from './sections';

// The Service definition, as the mock's `PRINTER.Service` has it (MOCK k8s-resource-definitions.js:775-780; ch17 K60.3): after the name, Type, Cluster IP, External IP, Ports and Age. The Columns chooser's set
// (Selector, Session affinity, ...) waits for the list page to have it. A Service has no lifecycle state, so it shows none.

const identity = { group: '', version: 'v1', resource: 'services' } as const;

export const serviceDefinition: KindDefinition<ServiceRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Service',
  shortNames: ['svc'],
  namespaced: true,
  nouns: { one: 'Service', other: 'Services' },
  page: 'services',
  tile: { icon: 'waypoints', tone: 'blue' },
  model: {
    row: serviceRow,
    rows: serviceRows,
    searchText: serviceSearchText,
    record: serviceRecord,
  },
  reads: ['/spec/type', '/spec/clusterIP', '/spec/externalName', '/spec/externalIPs', '/spec/ports/*/port', '/spec/ports/*/nodePort', '/spec/ports/*/protocol', '/status/loadBalancer/ingress'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // The mock declares 110 px for the type (`LoadBalancer` and `ExternalName` are its longest words) and 113 px for an address.
    column('type', 'Type', 'fixed', 110, 'left', 'text'),
    column('clusterIP', 'Cluster IP', 'fixed', 113, 'left', 'text'),
    column('externalIP', 'External IP', 'flex', 113, 'left', 'text'),
    column('ports', 'Ports', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(serviceRecord, [
      {
        id: 'type',
        label: 'Type',
        aliases: ['Kind', 'Exposure'],
        visual: { icon: 'waypoints', tone: 'blue' },
        description: 'Match the Service type declared in its spec.',
        kind: 'choice',
        options: [
          { value: 'ClusterIP', label: 'ClusterIP' },
          { value: 'NodePort', label: 'NodePort' },
          { value: 'LoadBalancer', label: 'LoadBalancer' },
          { value: 'ExternalName', label: 'ExternalName' },
        ],
        paths: ['/spec/type'],
        read: ({ type }) => type,
      },
      {
        id: 'headless',
        label: 'Headless',
        visual: { icon: 'waypoints', tone: 'blue' },
        description: 'Headless Services set their cluster IP to None.',
        kind: 'choice',
        options: [
          { value: 'yes', label: 'Headless' },
          { value: 'no', label: 'Not headless' },
        ],
        paths: ['/spec/clusterIP', '/spec/type'],
        read: ({ clusterIP, type }) => {
          if (clusterIP !== undefined) return clusterIP === 'None' ? 'yes' : 'no';
          return type === 'ExternalName' ? 'no' : undefined;
        },
      },
    ], { pinned: ['type'] }),
    // The menu of a Service's row: the `service-actions` point and the facts of the row's own Service, made when the row's menu opens from the record the row came from (`rowMenu`: located the way its page locates it, so a row and the page say the same of the same Service).
    rowOutlet: (row) => rowMenu(serviceRecord(row), row, serviceDefinition, serviceMenu),
    useRowFacts: useRowCapabilities,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'type',
      sortValue: (row) => row.type,
      display: ({ type }) => textCell(type, 'The Service states no type.'),
    },
    {
      id: 'clusterIP',
      sortValue: (row) => row.clusterIP,
      display: ({ clusterIP }) => textCell(clusterIP, 'The Service has no cluster address.', true),
    },
    {
      id: 'externalIP',
      sortValue: (row) => row.externalIP?.join(', '),
      display: ({ externalIP }) => namesCell(externalIP, Infinity, 'The Service has no external address.', true),
    },
    // Every port, joined by a comma and a space (the mock's `Cell.mono(value.join(', '))`); the column cuts what does not fit.
    {
      id: 'ports',
      sortValue: (row) => row.ports?.join(', '),
      display: ({ ports }) => namesCell(ports, Infinity, 'The Service has no ports.', true),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The Service has no creation time.'),
    },
  ],
  // The page of one Service (`./detail.ts`), drawn by the generic detail page. It places the tabs of `service-tabs` and the menu of its header (`service-actions`), and says the tabs ahead of its data (`tabPoints`), which is also what lets a row's menu open one of them.
  detail: {
    page: 'service',
    identity: ['namespace', 'name'],
    overview: serviceOverview,
    useSections: useServiceSections,
    hostDelete: true,
    // Forward port forwards a port the Service serves to one of the pods its selector finds, through the host's port forwarding: the page's own command (`../../forward/service`).
    useSessions: serviceSessions(() => serviceDefinition),
    placeExtensions: servicePlacement,
    tabPoints: [serviceTabs.id],
  },
};
