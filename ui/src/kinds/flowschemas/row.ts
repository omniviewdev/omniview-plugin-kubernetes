import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { flowSchemaObject } from './object';

/** What the list holds of one FlowSchema. A field the object does not hold is undefined. */
export type FlowSchemaRow = KindRow & {
  readonly priorityLevel: string | undefined;
  readonly precedence: number | undefined;
  readonly distinguisher: string | undefined;
  /** The `Dangling` condition, which kubectl prints as MISSINGPL: undefined while the server has not said. */
  readonly missingLevel: boolean | undefined;
  readonly rules: number;
  /** `<type>=<status>`. */
  readonly conditions: readonly string[] | undefined;
};

export const { row: flowSchemaRow, rows: flowSchemaRows, searchText: flowSchemaSearchText, record: flowSchemaRecord } = rowModel(
  (host): FlowSchemaRow => {
    const schema = flowSchemaObject(host);
    const dangling = schema.conditions.find(({ type }) => type === 'Dangling')?.status;
    const conditions = schema.conditions.flatMap(({ type, status }) => (type === undefined ? [] : [`${type}=${status ?? 'Unknown'}`]));
    return {
      ...identityOf(host, schema, false),
      priorityLevel: schema.priorityLevel,
      precedence: schema.precedence,
      distinguisher: schema.distinguisher,
      missingLevel: dangling === 'True' ? true : dangling === 'False' ? false : undefined,
      rules: schema.rules.length,
      conditions: conditions.length === 0 ? undefined : conditions,
    };
  },
  (row) => [row.name, row.priorityLevel, row.distinguisher],
  true,
);
