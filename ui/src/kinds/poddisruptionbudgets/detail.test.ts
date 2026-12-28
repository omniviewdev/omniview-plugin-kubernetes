import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { rowOf } from '../detail/testing';
import { hostRecord, idOf, type Capture } from '../testing';

import { podDisruptionBudgetDefinition } from './definition';
import { podDisruptionBudgetOverview } from './detail';

// The captured objects are the ones of the list's golden (fixtures/poddisruptionbudgets-table.json): one response of a real API server.
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/poddisruptionbudgets-table.json'), 'utf8')) as { captures: readonly Capture[] };
const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const resolve = (ref: { kind: string; name: string }) => ({ page: ref.kind.toLowerCase(), params: { name: ref.name } });
const pageOf = (object: unknown) => podDisruptionBudgetOverview(hostRecord(object, undefined, podDisruptionBudgetDefinition.type), resolve);

const budget = (spec: unknown, status?: unknown) => ({ metadata: { name: 'a', namespace: 'b', generation: 1 }, spec, ...(status === undefined ? {} : { status }) });
const counts = (overview: ReturnType<typeof pageOf>) => ['Allowed disruptions', 'Current healthy', 'Desired healthy', 'Expected Pods'].map((label) => rowOf(overview, label));

describe('the page of a PodDisruptionBudget', () => {
  it('says what it keeps, what may be disrupted, what it counted and which Pods it selects', () => {
    const overview = pageOf(budget(
      { minAvailable: '50%', selector: { matchLabels: { app: 'web' } } },
      { observedGeneration: 1, disruptionsAllowed: 0, currentHealthy: 1, desiredHealthy: 2, expectedPods: 3, conditions: [{ type: 'DisruptionAllowed', status: 'False', reason: 'InsufficientPods' }] },
    ));
    expect(rowOf(overview, 'Min available')).toBe('50%');
    expect(rowOf(overview, 'Max unavailable')).toBeUndefined();
    expect(counts(overview)).toEqual(['0', '1', '2', '3']);
    expect(rowOf(overview, 'Selector')).toBe('app=web');
    expect(overview.conditions).toMatchObject([{ type: 'DisruptionAllowed', reason: 'InsufficientPods' }]);
  });

  it('calls the counts of a budget no controller has read not known, never zero', () => {
    const overview = pageOf(budget({ maxUnavailable: 1 }, { disruptionsAllowed: 0, currentHealthy: 0, desiredHealthy: 0, expectedPods: 0 }));
    expect(rowOf(overview, 'Max unavailable')).toBe('1');
    expect(counts(overview)).toEqual(['Not known', 'Not known', 'Not known', 'Not known']);
  });

  it('tells a selector of every Pod from a selector of none', () => {
    expect(rowOf(pageOf(budget({ selector: {} })), 'Selector')).toBe('All Pods in the namespace');
    expect(rowOf(pageOf(budget({})), 'Selector')).toBe('None: it selects no Pod');
  });

  it.each(objects.map((object) => [idOf(object), object] as const))('draws %s of the cluster', (_id, object) => {
    expect(() => pageOf(object)).not.toThrow();
  });

  it('is the page `poddisruptionbudget`, by namespace and name, with Delete', () => {
    expect(podDisruptionBudgetDefinition.detail).toMatchObject({ page: 'poddisruptionbudget', identity: ['namespace', 'name'], overview: podDisruptionBudgetOverview, hostDelete: true });
  });
});
