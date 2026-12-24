import type { DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, strings } from '../detail/object';
import { facts, overviewModel, presentSections, textFact, type KindOverview } from '../detail/overview';
import type { CellRow } from '../detail/table';
import { QUOTA_COLUMNS, quotaRow } from '../namespaces/sections';
import { isObject, member, objects, text, type Json } from '../object';
import { quantityOf } from '../quantity';

import { resourceQuotaRow } from './row';

// The page of one ResourceQuota: each resource it limits with what is used of it, as a Namespace's page draws its quotas, and what narrows the objects it counts.

const NOTHING: Json = {};

const OPERATORS: Readonly<Record<string, string>> = { In: 'in', NotIn: 'not in', Exists: 'is set', DoesNotExist: 'is not set' };

/** `PriorityClass in (high, mid)`, one piece for each expression of `spec.scopeSelector`. A scope that is not about PriorityClass has only its name, as in `spec.scopes`. */
function scopeSelectorText(selector: unknown): string {
  return (objects(member(selector, 'matchExpressions')) ?? []).map((expression) => {
    const scope = text(expression.scopeName) ?? '';
    const operator = text(expression.operator) ?? '';
    if (operator === 'Exists' && scope !== 'PriorityClass') {
      return scope;
    }

    const values = Array.isArray(expression.values) ? expression.values.filter((value) => typeof value === 'string') : [];
    return `${scope} ${OPERATORS[operator] ?? operator}${values.length === 0 ? '' : ` (${values.join(', ')})`}`;
  }).join(', ');
}

export const resourceQuotaOverview = overviewModel((host): KindOverview => {
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  // The status holds what the controller enforces; a quota it has not counted yet has only its spec.
  const hard = strings(member(body.status, 'hard') ?? member(body.spec, 'hard'));
  const used = strings(member(body.status, 'used'));
  const listed = member(body.spec, 'scopes');
  const scopes = Array.isArray(listed) ? listed.filter((scope) => typeof scope === 'string') : [];
  const quota = { name: meta.name ?? '', scopes };
  const rows = Object.keys(hard).sort().map((name) => {
    const limit = quantityOf(hard[name]);
    const spent = used[name] === undefined ? undefined : quantityOf(used[name]);
    return quotaRow(quota, { name, hard: hard[name], used: used[name], ...(limit === undefined || limit === 0 || spent === undefined ? {} : { ratio: spent / limit }) });
  });
  return {
    state: undefined,
    createdAt: resourceQuotaRow(host).createdAt,
    details: facts(
      textFact('scopes', 'Scopes', scopes.join(', ')),
      textFact('scopeSelector', 'Scope selector', scopeSelectorText(member(body.spec, 'scopeSelector')), { wide: true }),
    ),
    sections: presentSections(rows.length === 0
      ? undefined
      : { id: 'usage', kind: 'table', title: 'Used of the limit', count: rows.length, priority: 20, placement: 'main', columns: QUOTA_COLUMNS, rows, getRowKey: (row) => row.id } satisfies DetailTableSection<CellRow>),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
