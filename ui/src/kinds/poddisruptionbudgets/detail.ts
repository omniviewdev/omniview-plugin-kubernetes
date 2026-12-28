import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta, selectorOf } from '../detail/object';
import { facts, overviewModel, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { intOrString, selectorItems } from '../detail/text';
import { count, isObject, member, type Json } from '../object';

import { podDisruptionBudgetRow } from './row';

// The page of one PodDisruptionBudget: what it keeps of its Pods, how many may be disrupted now, what it counted and which Pods it selects.

const NOTHING: Json = {};

export const podDisruptionBudgetOverview = overviewModel((host): KindOverview => {
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  const conditions = conditionInputs(member(body.status, 'conditions'));
  // The server writes zero for every count of a budget no controller has read yet: those are not counts.
  const read = member(body.status, 'observedGeneration') !== undefined || (conditions?.length ?? 0) > 0;
  const number = (name: string): string => (read ? count(member(body.status, name))?.toLocaleString('en-US') : undefined) ?? 'Not known';
  const selector = member(body.spec, 'selector');
  const items = selectorItems(selectorOf(selector));
  return {
    state: undefined,
    createdAt: podDisruptionBudgetRow(host).createdAt,
    details: facts(
      textFact('minAvailable', 'Min available', intOrString(member(body.spec, 'minAvailable'))),
      textFact('maxUnavailable', 'Max unavailable', intOrString(member(body.spec, 'maxUnavailable'))),
      textFact('allowed', 'Allowed disruptions', number('disruptionsAllowed')),
      textFact('currentHealthy', 'Current healthy', number('currentHealthy')),
      textFact('desiredHealthy', 'Desired healthy', number('desiredHealthy')),
      textFact('expectedPods', 'Expected Pods', number('expectedPods')),
      items.length > 0
        ? tagsFact('selector', 'Selector', items, { wide: true })
        : textFact('selector', 'Selector', isObject(selector) ? 'All Pods in the namespace' : 'None: it selects no Pod', { wide: true }),
    ),
    conditions: conditionRows(conditions),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
