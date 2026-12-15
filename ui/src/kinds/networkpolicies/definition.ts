import type { Value } from '@omniviewdev/runtime/ui/v2';

import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { networkPolicyOverview } from './detail';
import {
  networkPolicyRecord,
  networkPolicyRow,
  networkPolicyRows,
  networkPolicySearchText,
  type NetworkPolicyRow,
} from './row';
import { usePolicySections } from './sections';

// The NetworkPolicy definition, as the mock's `PRINTER.NetworkPolicy` has it (MOCK k8s-resource-definitions.js:797; ch17 K60.3): after the name, the Pod selector and Age. The Columns chooser's set
// (Namespace, Policy types, Ingress rules, Egress rules) waits for the list page to have it. A NetworkPolicy has no state of its own, so it shows none.

const identity = {
  group: 'networking.k8s.io',
  version: 'v1',
  resource: 'networkpolicies',
} as const;

function readPolicyDirection(body: Extract<Value, { kind: 'map' }>, direction: 'Ingress' | 'Egress') {
  const spec = Object.hasOwn(body.value, 'spec') ? body.value.spec : undefined;
  if (spec === undefined) return undefined;
  if (spec.kind !== 'map') return null;
  const types = Object.hasOwn(spec.value, 'policyTypes') ? spec.value.policyTypes : undefined;
  if (types === undefined) return undefined;
  if (types.kind !== 'list' || types.value.length > 2) return null;
  if (types.value.length === 0) return undefined;

  let applies = false;
  for (const type of types.value) {
    if (type.kind !== 'string' || (type.value !== 'Ingress' && type.value !== 'Egress')) return null;
    if (type.value === direction) applies = true;
  }
  return applies ? 'yes' : 'no';
}

export const networkPolicyDefinition: KindDefinition<NetworkPolicyRow> = {
  identity,
  type: typeOf(identity),
  kind: 'NetworkPolicy',
  namespaced: true,
  nouns: { one: 'NetworkPolicy', other: 'NetworkPolicies' },
  page: 'networkpolicies',
  tile: { icon: 'brick-wall', tone: 'blue' },
  model: { row: networkPolicyRow, rows: networkPolicyRows, searchText: networkPolicySearchText, record: networkPolicyRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('podSelector', 'Pod selector', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(networkPolicyRecord, [
      {
        id: 'ingress',
        label: 'Ingress direction',
        visual: { icon: 'brick-wall', tone: 'blue' },
        description: 'Match policies that apply to ingress traffic, whether or not they allow it.',
        kind: 'choice',
        options: [
          { value: 'yes', label: 'Applies to ingress' },
          { value: 'no', label: 'Does not apply to ingress' },
        ],
        paths: ['/spec/policyTypes'],
        read: (_row, body) => readPolicyDirection(body, 'Ingress'),
      },
      {
        id: 'egress',
        label: 'Egress direction',
        visual: { icon: 'brick-wall', tone: 'blue' },
        description: 'Match policies that apply to egress traffic, whether or not they allow it.',
        kind: 'choice',
        options: [
          { value: 'yes', label: 'Applies to egress' },
          { value: 'no', label: 'Does not apply to egress' },
        ],
        paths: ['/spec/policyTypes'],
        read: (_row, body) => readPolicyDirection(body, 'Egress'),
      },
    ], { pinned: ['ingress', 'egress', 'labels', 'annotations'] }),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    // Every requirement, joined by a comma and a space; the column cuts what does not fit.
    {
      id: 'podSelector',
      sortValue: (row) => row.podSelector,
      display: ({ podSelector }) => textCell(podSelector, 'The policy states no pod selector.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }, now) => ageCell(createdAt, now, 'The policy has no creation time.'),
    },
  ],
  // The page of one NetworkPolicy (`./detail.ts`), drawn by the generic detail page.
  detail: { page: 'networkpolicy', identity: ['namespace', 'name'], overview: networkPolicyOverview, useSections: usePolicySections, hostDelete: true },
};
