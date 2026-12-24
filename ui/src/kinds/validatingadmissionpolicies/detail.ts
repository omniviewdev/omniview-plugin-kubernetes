import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, textFact, type KindOverview } from '../detail/overview';
import { matchConditionsFact, rulesText, selectorFacts } from '../mutatingwebhookconfigurations/webhooks';
import { isObject, member, type Json } from '../object';

import { validatingAdmissionPolicyObject } from './object';
import { validatingAdmissionPolicyRow } from './row';

// The page of one ValidatingAdmissionPolicy: what it matches and what narrows that, the parameters it takes, what happens when it cannot be evaluated, and each validation with its message.

const NOTHING: Json = {};

export const validatingAdmissionPolicyOverview = overviewModel((host): KindOverview => {
  const row = validatingAdmissionPolicyRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  const match = member(body.spec, 'matchConstraints');
  const validations = (validatingAdmissionPolicyObject(host).validations ?? []).map((entry, index): DetailListRow => ({
    id: `validation-${index}`,
    title: { kind: 'text', text: entry.expression ?? 'No expression', mono: true },
    detail: entry.message,
  }));
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('validations', 'Validations', row.validations?.toLocaleString('en-US')),
      textFact('paramKind', 'Param kind', row.paramKind),
      textFact('failurePolicy', 'Failure policy', row.failurePolicy),
      textFact('matches', 'Match constraints', rulesText(member(match, 'resourceRules')), { wide: true }),
      textFact('excluded', 'Excluded rules', rulesText(member(match, 'excludeResourceRules')), { wide: true }),
      ...selectorFacts(match),
      matchConditionsFact(body.spec),
    ),
    sections: presentSections(listOf('validations', 'Validations', validations, { priority: 20 })),
    conditions: conditionRows(conditionInputs(member(body.status, 'conditions'))),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
