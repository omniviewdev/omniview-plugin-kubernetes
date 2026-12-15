import { GENERIC_TILE, column, typeOf, type KindDefinition } from '../definition';
import { ageCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { ingressClassOverview } from './detail';
import {
  ingressClassRecord,
  ingressClassRow,
  ingressClassRows,
  ingressClassSearchText,
  type IngressClassRow,
} from './row';
import { useIngressClassSections } from './sections';

// The IngressClass definition, as the mock's `PRINTER.IngressClass` has it (MOCK k8s-resource-definitions.js:796; ch17 K60.3): after the name, Controller, Parameters and Age. The Columns chooser's Default (the
// annotation `ingressclass.kubernetes.io/is-default-class`) is not a column here. IngressClass reads are cluster-scoped, with no state word.

const identity = { group: 'networking.k8s.io', version: 'v1', resource: 'ingressclasses' } as const;

export const ingressClassDefinition: KindDefinition<IngressClassRow> = {
  identity,
  type: typeOf(identity),
  kind: 'IngressClass',
  namespaced: false,
  nouns: { one: 'IngressClass', other: 'IngressClasses' },
  page: 'ingressclasses',
  // The mock's glyph is a list as a tree (Lucide `list-tree`), which the kit's registry does not have yet: the generic tile stands for it.
  tile: GENERIC_TILE,
  model: { row: ingressClassRow, rows: ingressClassRows, searchText: ingressClassSearchText, record: ingressClassRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('controller', 'Controller', 'flex', 72, 'left', 'text'),
    column('parameters', 'Parameters', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(ingressClassRecord, [
      {
        id: 'controller',
        label: 'Controller',
        visual: { icon: 'globe', tone: 'blue' },
        description: 'Match the controller name declared by the IngressClass.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/spec/controller'],
        read: ({ controller }) => controller,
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
      id: 'controller',
      sortValue: (row) => row.controller,
      display: ({ controller }) => textCell(controller, 'The class names no controller.'),
    },
    {
      id: 'parameters',
      sortValue: (row) => row.parameters,
      display: ({ parameters }) => textCell(parameters, 'The class has no parameters.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }, now) => ageCell(createdAt, now, 'The class has no creation time.'),
    },
  ],
  // The page of one IngressClass (`./detail.ts`), drawn by the generic detail page.
  detail: { page: 'ingressclass', identity: ['name'], overview: ingressClassOverview, useSections: useIngressClassSections, hostDelete: true },
};
