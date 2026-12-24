import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, isObject, member, metadataOf, objects, text, type Json, type ObjectMeta } from '../object';

// The part of a FlowSchema that the list and the page read. Anything the object does not hold is absent here, and stays absent downstream (`../object.ts`).

export type FlowSchemaObject = {
  readonly metadata?: ObjectMeta;
  readonly priorityLevel?: string;
  readonly precedence?: number;
  readonly distinguisher?: string;
  /** `spec.rules` as the object holds them. */
  readonly rules: readonly Json[];
  readonly conditions: ReadonlyArray<{ readonly type?: string; readonly status?: string }>;
};

function toFlowSchema(value: unknown): FlowSchemaObject {
  if (!isObject(value)) {
    return { rules: [], conditions: [] };
  }

  const { spec, status } = value;
  return {
    metadata: metadataOf(value.metadata),
    priorityLevel: text(member(member(spec, 'priorityLevelConfiguration'), 'name')) || undefined,
    precedence: count(member(spec, 'matchingPrecedence')),
    distinguisher: text(member(member(spec, 'distinguisherMethod'), 'type')) || undefined,
    rules: objects(member(spec, 'rules')) ?? [],
    conditions: (objects(member(status, 'conditions')) ?? []).map((condition) => ({ type: text(condition.type), status: text(condition.status) })),
  };
}

/** The FlowSchema a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function flowSchemaObject(host: HostRecord): FlowSchemaObject {
  return toFlowSchema(host.record.body);
}
