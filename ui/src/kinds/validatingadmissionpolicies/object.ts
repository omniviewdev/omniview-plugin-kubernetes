import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { ruleResources } from '../mutatingwebhookconfigurations/webhooks';
import { isObject, member, metadataOf, objects, text, type ObjectMeta } from '../object';

// The part of a ValidatingAdmissionPolicy that the list and the page read.

export type ValidatingAdmissionPolicyObject = {
  readonly metadata?: ObjectMeta;
  readonly failurePolicy?: string;
  /** `apiVersion/kind` of the parameters, as kubectl prints it; absent for a policy that takes none. */
  readonly paramKind?: string;
  readonly validations?: ReadonlyArray<{ readonly expression?: string; readonly message?: string }>;
  /** `group/resource` of each resource rule it matches. */
  readonly matches: readonly string[];
};

function toPolicy(value: unknown): ValidatingAdmissionPolicyObject {
  if (!isObject(value)) {
    return { matches: [] };
  }

  const { spec } = value;
  const paramKind = member(spec, 'paramKind');
  return {
    metadata: metadataOf(value.metadata),
    failurePolicy: text(member(spec, 'failurePolicy')),
    paramKind: isObject(paramKind) ? `${text(paramKind.apiVersion) ?? ''}/${text(paramKind.kind) ?? ''}` : undefined,
    // The API omits an empty list.
    validations: (objects(member(spec, 'validations')) ?? []).map((entry) => ({ expression: text(entry.expression), message: text(entry.message) || undefined })),
    matches: (objects(member(member(spec, 'matchConstraints'), 'resourceRules')) ?? []).map(ruleResources),
  };
}

/** The ValidatingAdmissionPolicy a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function validatingAdmissionPolicyObject(host: HostRecord): ValidatingAdmissionPolicyObject {
  return toPolicy(host.record.body);
}
