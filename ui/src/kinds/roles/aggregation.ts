import type { TagItem } from '@omniviewdev/kit';
import type { DetailKvSection } from '@omniviewdev/runtime/ui/pages/v1';

import { card, tagsFact, textFact } from '../detail/overview';
import { isObject, objects, text } from '../object';

// What a ClusterRole says of aggregation, from its own fields: the selectors of its `aggregationRule` (the roles whose rules the control plane copies into it) and the labels that offer its own rules to other roles
// (`rbac.authorization.k8s.io/aggregate-to-<name>: "true"`). Which ClusterRoles select THIS role is a fact about other objects and is not drawn here.

const AGGREGATE_TO = /^rbac\.authorization\.k8s\.io\/aggregate-to-./u;

const strings = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

/** The chips of one selector: each label it requires as `key=value`, each expression as the key and what it asks (`In prod, stage`, `Exists`). A selector that asks nothing selects every ClusterRole, which the one chip `everything` says. */
export function selectorTags(selector: unknown): readonly TagItem[] {
  if (!isObject(selector)) {
    return [];
  }

  const labels = isObject(selector.matchLabels) ? Object.entries(selector.matchLabels).flatMap(([key, value]): readonly TagItem[] => (typeof value === 'string' ? [{ key, value }] : [])) : [];
  const expressions = (objects(selector.matchExpressions) ?? []).flatMap((expression): readonly TagItem[] => {
    const key = text(expression.key);
    const operator = text(expression.operator);
    if (key === undefined || operator === undefined) {
      return [];
    }

    const values = strings(expression.values);
    return [{ key, value: values.length === 0 ? operator : `${operator} ${values.join(', ')}` }];
  });
  const tags = [...labels, ...expressions];
  return tags.length === 0 ? [{ key: 'everything' }] : tags;
}

/** The labels that offer the role's rules to roles that select them, as chips. */
export const aggregateToTags = (labels: Readonly<Record<string, string>>): readonly TagItem[] =>
  Object.entries(labels)
    .filter(([key, value]) => AGGREGATE_TO.test(key) && value === 'true')
    .map(([key, value]) => ({ key, value }));

/** The card of aggregation, or nothing for a role that has no part in it. */
export function aggregationCard(body: unknown, labels: Readonly<Record<string, string>>): DetailKvSection | undefined {
  const rule = isObject(body) && isObject(body.aggregationRule) ? body.aggregationRule : undefined;
  const selectors = (rule === undefined ? [] : (objects(rule.clusterRoleSelectors) ?? [])).map(selectorTags);
  return card(
    'aggregation',
    'Aggregation',
    [
      rule === undefined ? undefined : textFact('managed', 'Rules', 'Filled in by the control plane', { tip: 'The rules of every ClusterRole one of the selectors matches are copied into this role. A rule written here by hand is overwritten.' }),
      ...selectors.map((tags, index) => tagsFact(`selector-${index}`, selectors.length === 1 ? 'Aggregates roles with' : `Aggregates roles with (${index + 1})`, tags, { wide: true })),
      tagsFact('feeds', 'Offers its rules to', aggregateToTags(labels), { wide: true }),
    ],
    { priority: 22 },
  );
}
