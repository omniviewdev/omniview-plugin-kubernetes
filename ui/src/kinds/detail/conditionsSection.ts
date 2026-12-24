import type { DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';

import type { ConditionRow } from './conditions';

// The Conditions of an object's page, as the contract's list section: one list for every kind and for the Pod's page, because a condition says the same wherever it is said.

/**
 * The Conditions of an object as a list: the condition with its role, its status with the reason after it, and the time of the last change. A condition that is not as it should be says its message under it, where it is read without a pointer; a
 * healthy one keeps it in the tip. A list and not a table, so that it shares a row of the page with the facts of the object. Nothing for none.
 */
export function conditionsSection(rows: readonly ConditionRow[], priority: number): DetailListSection | undefined {
  if (rows.length === 0) {
    return undefined;
  }

  return {
    id: 'conditions',
    kind: 'list',
    title: 'Conditions',
    count: rows.length,
    priority,
    rows: rows.map((row) => {
      const healthy = row.role === 'healthy';
      return {
        id: row.key,
        lead: { kind: 'status', label: row.type, role: row.role },
        title: { kind: 'text', text: row.reason === undefined ? row.status : `${row.status} \u00b7 ${row.reason}` },
        ...(row.changedAt === undefined ? {} : { meta: { kind: 'age', at: row.changedAt } }),
        ...(row.message === undefined ? {} : healthy ? { tip: row.message } : { detail: row.message, tip: row.message }),
      };
    }),
  };
}
