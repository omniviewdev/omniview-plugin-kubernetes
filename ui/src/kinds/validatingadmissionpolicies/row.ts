import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { validatingAdmissionPolicyObject } from './object';

/** What the list holds of one ValidatingAdmissionPolicy. A field the object does not hold is undefined. */
export type ValidatingAdmissionPolicyRow = KindRow & {
  readonly validations: number | undefined;
  readonly paramKind: string | undefined;
  readonly failurePolicy: string | undefined;
  readonly matches: readonly string[] | undefined;
};

export const {
  row: validatingAdmissionPolicyRow,
  rows: validatingAdmissionPolicyRows,
  searchText: validatingAdmissionPolicySearchText,
  record: validatingAdmissionPolicyRecord,
} = rowModel(
  (host): ValidatingAdmissionPolicyRow => {
    const policy = validatingAdmissionPolicyObject(host);
    return {
      ...identityOf(host, policy, false),
      validations: policy.validations?.length,
      paramKind: policy.paramKind,
      failurePolicy: policy.failurePolicy,
      matches: policy.matches.length === 0 ? undefined : policy.matches,
    };
  },
  (row) => [row.name, row.paramKind, ...(row.matches ?? [])],
  true,
);
