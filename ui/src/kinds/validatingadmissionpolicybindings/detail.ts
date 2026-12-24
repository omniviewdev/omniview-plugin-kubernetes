import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, textFact, type KindOverview } from '../detail/overview';
import { rulesText, selectorFacts } from '../mutatingwebhookconfigurations/webhooks';
import { isObject, member, type Json } from '../object';

import { validatingAdmissionPolicyBindingObject } from './object';
import { validatingAdmissionPolicyBindingRow } from './row';

// The page of one ValidatingAdmissionPolicyBinding: the policy it binds (a link), the parameters, what it narrows the policy to and what a failed validation does.

const NOTHING: Json = {};

export const validatingAdmissionPolicyBindingOverview = overviewModel((host, resolve): KindOverview => {
  const row = validatingAdmissionPolicyBindingRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  const match = member(member(body, 'spec'), 'matchResources');
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      refFact('policy', 'Policy', row.policy === undefined ? undefined : { kind: 'ValidatingAdmissionPolicy', name: row.policy }, { text: row.policy, resolve }),
      textFact('params', 'Param ref', row.params),
      textFact('notFound', 'When not found', validatingAdmissionPolicyBindingObject(host).notFound),
      textFact('actions', 'Actions', row.actions?.join(', ')),
      textFact('rules', 'Rules', rulesText(member(match, 'resourceRules')), { wide: true }),
      textFact('excluded', 'Excluded rules', rulesText(member(match, 'excludeResourceRules')), { wide: true }),
      ...selectorFacts(match),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
