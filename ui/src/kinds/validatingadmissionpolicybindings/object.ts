import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { ruleResources } from '../mutatingwebhookconfigurations/webhooks';
import { isObject, member, metadataOf, objects, text, type ObjectMeta } from '../object';

// The part of a ValidatingAdmissionPolicyBinding that the list and the page read.

export type ValidatingAdmissionPolicyBindingObject = {
  readonly metadata?: ObjectMeta;
  readonly policyName?: string;
  /** `namespace/name` or the name of the parameters, or `By selector`; absent for a binding that names none. */
  readonly params?: string;
  readonly notFound?: string;
  readonly actions: readonly string[];
  /** The resources the binding narrows the policy to, else by which selector it narrows it; absent for a binding that narrows nothing. */
  readonly matches?: string;
};

function paramsOf(value: unknown): string | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  const name = text(value.name);
  const namespace = text(value.namespace);
  return name === undefined || name === '' ? (isObject(value.selector) ? 'By selector' : undefined) : namespace === undefined || namespace === '' ? name : `${namespace}/${name}`;
}

/** A selector that names something: the API writes `{}` for the one that matches everything. */
const narrows = (value: unknown): boolean => isObject(value) && Object.keys(value).length > 0;

function matchesOf(value: unknown): string | undefined {
  const rules = (objects(member(value, 'resourceRules')) ?? []).map(ruleResources);
  const by = [narrows(member(value, 'namespaceSelector')) ? 'namespace' : undefined, narrows(member(value, 'objectSelector')) ? 'object' : undefined].filter((word) => word !== undefined);
  const parts = [...rules, ...(by.length === 0 ? [] : [`By ${by.join(' and ')} selector`])];
  return parts.length === 0 ? undefined : parts.join(', ');
}

function toBinding(value: unknown): ValidatingAdmissionPolicyBindingObject {
  if (!isObject(value)) {
    return { actions: [] };
  }

  const { spec } = value;
  const actions = member(spec, 'validationActions');
  return {
    metadata: metadataOf(value.metadata),
    policyName: text(member(spec, 'policyName')) || undefined,
    params: paramsOf(member(spec, 'paramRef')),
    notFound: text(member(member(spec, 'paramRef'), 'parameterNotFoundAction')),
    actions: Array.isArray(actions) ? actions.filter((action): action is string => typeof action === 'string') : [],
    matches: matchesOf(member(spec, 'matchResources')),
  };
}

/** The binding a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function validatingAdmissionPolicyBindingObject(host: HostRecord): ValidatingAdmissionPolicyBindingObject {
  return toBinding(host.record.body);
}
