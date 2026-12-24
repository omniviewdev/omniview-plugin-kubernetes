import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, textFact, type KindOverview } from '../detail/overview';
import { isObject, member, type Json } from '../object';

import { validatingAdmissionPolicyObject } from './object';
import { validatingAdmissionPolicyRow } from './row';

// The page of one ValidatingAdmissionPolicy: what it matches, the parameters it takes, what happens when it cannot be evaluated, and each validation with its message.

const NOTHING: Json = {};

export const validatingAdmissionPolicyOverview = overviewModel((host): KindOverview => {
  const row = validatingAdmissionPolicyRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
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
      textFact('matches', 'Match constraints', row.matches?.join(', '), { wide: true }),
    ),
    sections: presentSections(listOf('validations', 'Validations', validations, { priority: 20 })),
    conditions: conditionRows(conditionInputs(member(body.status, 'conditions'))),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
