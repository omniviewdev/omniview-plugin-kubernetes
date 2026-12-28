import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { validatingAdmissionPolicyBindingObject } from './object';

/** What the list holds of one ValidatingAdmissionPolicyBinding. A field the object does not hold is undefined. */
export type ValidatingAdmissionPolicyBindingRow = KindRow & {
  readonly policy: string | undefined;
  readonly params: string | undefined;
  readonly actions: readonly string[] | undefined;
  readonly matches: string | undefined;
};

export const {
  row: validatingAdmissionPolicyBindingRow,
  rows: validatingAdmissionPolicyBindingRows,
  searchText: validatingAdmissionPolicyBindingSearchText,
  record: validatingAdmissionPolicyBindingRecord,
} = rowModel(
  (host): ValidatingAdmissionPolicyBindingRow => {
    const binding = validatingAdmissionPolicyBindingObject(host);
    return {
      ...identityOf(host, binding, false),
      policy: binding.policyName,
      params: binding.params,
      actions: binding.actions.length === 0 ? undefined : binding.actions,
      matches: binding.matches,
    };
  },
  (row) => [row.name, row.policy, row.params],
  true,
);
