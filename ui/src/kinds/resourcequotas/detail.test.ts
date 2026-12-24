import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { rowOf, tableOf } from '../detail/testing';
import { hostRecord, idOf, type Capture } from '../testing';

import { resourceQuotaDefinition } from './definition';
import { resourceQuotaOverview } from './detail';

// The captured objects are the ones of the list's golden (fixtures/resourcequotas-table.json): one response of a real API server.
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/resourcequotas-table.json'), 'utf8')) as { captures: readonly Capture[] };
const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const resolve = (ref: { kind: string; name: string }) => ({ page: ref.kind.toLowerCase(), params: { name: ref.name } });
const pageOf = (object: unknown) => resourceQuotaOverview(hostRecord(object, undefined, resourceQuotaDefinition.type), resolve);
const captured = (id: string) => pageOf(objects.find((object) => idOf(object) === id)!);

describe('the page of a ResourceQuota', () => {
  it('says for each resource what is used of the hard limit, and the scopes', () => {
    const rows = tableOf(captured('quotas/compute'), 'usage');
    expect(rows?.[0]).toEqual(['Resource', 'Used']);
    expect(rows).toContainEqual(['limits.cpu', '800m of 2 \u00b7 40%']);
    expect(rows).toContainEqual(['pods', '3 of 10 \u00b7 30%']);
    expect(rowOf(captured('quotas/best-effort'), 'Scopes')).toBe('BestEffort');
  });

  it('shows a full quota as full, and a limit of zero with no share', () => {
    const overview = pageOf({ metadata: { name: 'a', namespace: 'b' }, spec: { hard: { pods: '2', secrets: '0' } }, status: { hard: { pods: '2', secrets: '0' }, used: { pods: '2', secrets: '0' } } });
    const section = overview.sections?.[0];
    expect(tableOf(overview, 'usage')?.slice(1)).toEqual([['pods', '2 of 2 \u00b7 100%'], ['secrets', '0 of 0']]);
    expect(section?.kind === 'table' ? section.columns[1]?.cell(section.rows[0]) : undefined).toMatchObject({ kind: 'ratio', value: 1 });
  });

  it('says a usage the server has not counted as not counted, never as zero', () => {
    expect(tableOf(pageOf({ metadata: { name: 'a', namespace: 'b' }, spec: { hard: { pods: '2' } } }), 'usage')?.slice(1)).toEqual([['pods', 'Not counted yet, limit 2']]);
  });

  it('says what a scope selector narrows it to', () => {
    const overview = pageOf({ metadata: { name: 'a', namespace: 'b' }, spec: { scopeSelector: { matchExpressions: [{ scopeName: 'PriorityClass', operator: 'In', values: ['high', 'mid'] }, { scopeName: 'PriorityClass', operator: 'DoesNotExist' }, { scopeName: 'BestEffort', operator: 'Exists' }] } } });
    expect(rowOf(overview, 'Scope selector')).toBe('PriorityClass in (high, mid), PriorityClass is not set, BestEffort');
  });

  it.each(objects.map((object) => [idOf(object), object] as const))('draws %s of the cluster', (_id, object) => {
    expect(() => pageOf(object)).not.toThrow();
  });

  it('is the page `resourcequota`, by namespace and name, with Delete', () => {
    expect(resourceQuotaDefinition.detail).toMatchObject({ page: 'resourcequota', identity: ['namespace', 'name'], overview: resourceQuotaOverview, hostDelete: true });
  });
});
