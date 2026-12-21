import type { DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import { none, stateCell } from '../display';

import type { ConditionRow } from './conditions';

// The Conditions table of an object's page, as the contract's table section with cells: one table for every kind and for the Pod's page, because a condition says the same wherever it is said.

/** The Conditions of an object as a table of cells: the condition with its role (its message in the tip), the status, the reason (the message in its tip) and the time of the last change. Nothing for none. */
export function conditionsSection(rows: readonly ConditionRow[], priority: number): DetailTableSection<ConditionRow> | undefined {
  if (rows.length === 0) {
    return undefined;
  }

  return {
    id: 'conditions',
    kind: 'table',
    title: 'Conditions',
    priority,
    columns: [
      { id: 'type', header: 'Condition', cell: (row) => stateCell({ word: row.type, role: row.role, tip: row.message }, 'No condition') },
      { id: 'status', header: 'Status', width: 88, cell: (row) => ({ kind: 'text', text: row.status }) },
      { id: 'reason', header: 'Reason', cell: (row) => (row.reason === undefined ? none('No reason') : { kind: 'text', text: row.reason, tip: row.message ?? row.reason }) },
      { id: 'changed', header: 'Last change', width: 112, align: 'end', cell: (row) => (row.changedAt === undefined ? none('No change time') : { kind: 'age', at: row.changedAt }) },
    ],
    rows,
    getRowKey: (row) => row.key,
  };
}
