import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { runtimeClassObject } from './object';

/** What the list holds of one RuntimeClass. A field the object does not hold is undefined. */
export type RuntimeClassRow = KindRow & {
  /** `handler`: kubectl's HANDLER. */
  readonly handler: string | undefined;
};

// The RuntimeClasses' rows: one per record object, computed once (`../rows.ts`). A RuntimeClass lives in no namespace, so its row has none, and it has no state word.
export const {
  row: runtimeClassRow,
  rows: runtimeClassRows,
  searchText: runtimeClassSearchText,
  record: runtimeClassRecord,
} = rowModel(
  (host): RuntimeClassRow => {
    const runtimeClass = runtimeClassObject(host);
    return { ...identityOf(host, runtimeClass, false), handler: runtimeClass.handler === '' ? undefined : runtimeClass.handler };
  },
  (row) => [row.name, row.handler],
  true,
);
