import { describe, expect, it } from 'vitest';

import { aggregationCard, aggregateToTags, selectorTags } from './aggregation';

const rowsOf = (card: ReturnType<typeof aggregationCard>) => card?.rows.map((row) => [row.label, row.value.kind === 'tags' ? row.value.items.map((tag) => (tag.value === undefined ? tag.key : `${tag.key}=${tag.value}`)) : row.value.kind === 'text' ? row.value.text : '']);

describe('the aggregation of a ClusterRole', () => {
  it('says the labels a selector requires and what its expressions ask', () => {
    expect(selectorTags({ matchLabels: { a: '1' }, matchExpressions: [{ key: 'env', operator: 'In', values: ['prod', 'stage'] }, { key: 'tier', operator: 'Exists' }] }).map((tag) => `${tag.key}:${tag.value}`)).toEqual(['a:1', 'env:In prod, stage', 'tier:Exists']);
  });

  it('says that a selector that asks nothing selects every role, and nothing for a selector that is not one', () => {
    expect(selectorTags({})).toEqual([{ key: 'everything' }]);
    expect(selectorTags('x')).toEqual([]);
  });

  it('draws the selectors of the rule, said once for each, and that the control plane fills in the rules', () => {
    const card = aggregationCard({ aggregationRule: { clusterRoleSelectors: [{ matchLabels: { 'rbac.example/aggregate-to-view': 'true' } }, { matchLabels: { x: 'y' } }] } }, {});
    expect(rowsOf(card)).toEqual([['Rules', 'Filled in by the control plane'], ['Aggregates roles with (1)', ['rbac.example/aggregate-to-view=true']], ['Aggregates roles with (2)', ['x=y']]]);
  });

  it('does not number a lone selector', () => {
    expect(rowsOf(aggregationCard({ aggregationRule: { clusterRoleSelectors: [{ matchLabels: { x: 'y' } }] } }, {}))?.[1]?.[0]).toBe('Aggregates roles with');
  });

  it('draws the labels that offer its rules to other roles, only when their value is true', () => {
    const labels = { 'rbac.authorization.k8s.io/aggregate-to-admin': 'true', 'rbac.authorization.k8s.io/aggregate-to-edit': 'false', 'rbac.authorization.k8s.io/other': 'true' };
    expect(aggregateToTags(labels)).toEqual([{ key: 'rbac.authorization.k8s.io/aggregate-to-admin', value: 'true' }]);
    expect(rowsOf(aggregationCard({}, labels))).toEqual([['Offers its rules to', ['rbac.authorization.k8s.io/aggregate-to-admin=true']]]);
  });

  it('is no card for a role that has no part in aggregation', () => {
    expect(aggregationCard({ rules: [] }, { team: 'a' })).toBeUndefined();
    expect(aggregationCard(undefined, {})).toBeUndefined();
  });
});
