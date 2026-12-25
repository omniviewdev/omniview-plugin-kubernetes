import type { DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';

import type { ConditionRow } from './conditions';

// The Conditions of an object's page, as the contract's list section: one list for every kind and for the Pod's page, because a condition says the same wherever it is said.

/**
 * The Conditions of an object as a list: the condition with its role, its status with the reason after it, and the time of the last change. Every row is one line in every state, so a flip moves nothing: the message is in the
 * row's tip and, whole and with Copy, in the card the host opens for `note` (a host that does not know `note` leaves it out). A list and not a table, so that it shares a row of the page with the facts of the object. Nothing for none.
 */
export function conditionsSection(rows: readonly ConditionRow[], priority: number): DetailListSection | undefined {
  if (rows.length === 0) {
    return undefined;
  }

  const bad = rows.filter((row) => row.role === 'attention' || row.role === 'error').length;
  return {
    // Said only when there is one: a bad one among many can be below the fold. A host that does not know the member leaves it out.
    ...(bad === 0 ? {} : { meta: `${bad} not OK` }),
    id: 'conditions',
    kind: 'list',
    title: 'Conditions',
    count: rows.length,
    priority,
    rows: rows.map((row) => ({
      id: row.key,
      lead: { kind: 'status', label: row.type, role: row.role },
      title: { kind: 'text', text: row.reason === undefined ? row.status : `${row.status} \u00b7 ${row.reason}` },
      ...(row.changedAt === undefined ? {} : { meta: { kind: 'age', at: row.changedAt } }),
      ...(row.message === undefined ? {} : { tip: row.message }),
      // What the row may cut and the card holds whole.
      ...((row.message ?? row.reason) === undefined ? {} : { note: row.message ?? row.reason }),
    })),
  };
}
