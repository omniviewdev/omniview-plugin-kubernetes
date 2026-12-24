import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, refFact, textFact, type KindOverview } from '../detail/overview';
import { isObject, member, objects, text, type Json } from '../object';

import { flowSchemaObject } from './object';
import { flowSchemaRow } from './row';

// The page of one FlowSchema: the priority level it sends requests to (a link), its precedence and distinguisher, and each rule as who it matches and what they ask for.

const NOTHING: Json = {};

const words = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** `User alice`, `Group system:masters`, `ServiceAccount kube-system/default`. */
function subjectText(subject: Json): string {
  const kind = text(subject.kind) ?? '';
  const named = member(subject, kind.charAt(0).toLowerCase() + kind.slice(1));
  const namespace = text(member(named, 'namespace'));
  const name = text(member(named, 'name')) ?? '';
  return `${kind} ${namespace === undefined ? name : `${namespace}/${name}`}`;
}

function ruleRows(rules: readonly Json[]): readonly DetailListRow[] {
  return rules.map((rule, index) => {
    const asked = [
      ...(objects(rule.resourceRules) ?? []).map((entry) => `${words(entry.verbs).join(', ')} ${words(entry.resources).join(', ')}`),
      ...(objects(rule.nonResourceRules) ?? []).map((entry) => `${words(entry.verbs).join(', ')} ${words(entry.nonResourceURLs).join(', ')}`),
    ];
    return {
      id: `rule-${index}`,
      title: { kind: 'text', text: (objects(rule.subjects) ?? []).map(subjectText).join(', ') || 'No subject' },
      detail: asked.join(' · '),
    };
  });
}

export const flowSchemaOverview = overviewModel((host, resolve): KindOverview => {
  const row = flowSchemaRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      refFact('priorityLevel', 'Priority level', row.priorityLevel === undefined ? undefined : { kind: 'PriorityLevelConfiguration', name: row.priorityLevel }, { text: row.priorityLevel, resolve }),
      textFact('precedence', 'Matching precedence', row.precedence?.toLocaleString('en-US')),
      textFact('distinguisher', 'Distinguisher method', row.distinguisher),
      textFact('missingLevel', 'Missing priority level', row.missingLevel === undefined ? undefined : row.missingLevel ? 'Yes' : 'No'),
    ),
    sections: presentSections(listOf('rules', 'Rules', ruleRows(flowSchemaObject(host).rules), { priority: 20 })),
    conditions: conditionRows(conditionInputs(member(body.status, 'conditions'))),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
