import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { rowOf, tableOf } from '../detail/testing';
import { hostRecord, idOf, type Capture } from '../testing';

import { horizontalPodAutoscalerDefinition } from './definition';
import { horizontalPodAutoscalerOverview } from './detail';

// The captured objects are the ones of the list's golden (fixtures/horizontalpodautoscalers-table.json): one response of a real API server.
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/horizontalpodautoscalers-table.json'), 'utf8')) as { captures: readonly Capture[] };
const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const resolve = (ref: { kind: string; name: string }) => ({ page: ref.kind.toLowerCase(), params: { name: ref.name } });
const pageOf = (object: unknown) => horizontalPodAutoscalerOverview(hostRecord(object, undefined, horizontalPodAutoscalerDefinition.type), resolve);
const captured = (id: string) => pageOf(objects.find((object) => idOf(object) === id)!);

const spec = (metrics: readonly unknown[]) => ({ scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' }, minReplicas: 2, maxReplicas: 8, metrics });
const autoscaler = (metrics: readonly unknown[], status?: unknown) => ({ apiVersion: 'autoscaling/v2', metadata: { name: 'web', namespace: 'shop' }, spec: spec(metrics), ...(status === undefined ? {} : { status }) });
const cpu = { type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } } };
const facts = (overview: ReturnType<typeof pageOf>) => ['Target', 'Min replicas', 'Max replicas', 'Current replicas', 'Desired replicas'].map((label) => rowOf(overview, label));

describe('the page of a HorizontalPodAutoscaler', () => {
  it('links what it scales and says its four counts', () => {
    const overview = captured('autoscale/web');
    expect(facts(overview)).toEqual(['Deployment/web', '1', '5', '1', '1']);
    expect(overview.details.find((fact) => fact.label === 'Target')?.cell).toMatchObject({ kind: 'ref', to: { page: 'deployment' } });
    expect(overview.conditions.map((condition) => condition.type)).toContain('AbleToScale');
    expect(rowOf(overview, 'Why it does not scale')).toBeUndefined();
  });

  it('says of each kind of metric what it reads against its target', () => {
    const metrics = [
      cpu,
      { type: 'Resource', resource: { name: 'memory', target: { type: 'AverageValue', averageValue: '100Mi' } } },
      { type: 'ContainerResource', containerResource: { name: 'cpu', container: 'app', target: { type: 'Utilization', averageUtilization: 60 } } },
      { type: 'Pods', pods: { metric: { name: 'requests' }, target: { type: 'AverageValue', averageValue: '1k' } } },
      { type: 'Object', object: { metric: { name: 'hits' }, describedObject: { kind: 'Ingress', name: 'main' }, target: { type: 'Value', value: '10' } } },
      { type: 'External', external: { metric: { name: 'queue', selector: { matchLabels: { q: 'a' } } }, target: { type: 'AverageValue', averageValue: '30' } } },
      { type: 'External', external: { metric: { name: 'queue', selector: { matchLabels: { q: 'b' } } }, target: { type: 'Value', value: '40' } } },
    ];
    const currentMetrics = [
      { type: 'External', external: { metric: { name: 'queue', selector: { matchLabels: { q: 'b' } } }, current: { value: '41' } } },
      { type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 0, averageValue: '1m' } } },
      { type: 'Resource', resource: { name: 'memory', current: { averageValue: '4Mi' } } },
      { type: 'ContainerResource', containerResource: { name: 'cpu', container: 'app', current: { averageUtilization: 3, averageValue: '2m' } } },
      { type: 'Pods', pods: { metric: { name: 'requests' }, current: { averageValue: '12' } } },
      { type: 'Object', object: { metric: { name: 'hits' }, describedObject: { kind: 'Ingress', name: 'main' }, current: { value: '7' } } },
      { type: 'External', external: { metric: { name: 'queue', selector: { matchLabels: { q: 'a' } } }, current: { averageValue: '5' } } },
    ];
    expect(tableOf(pageOf(autoscaler(metrics, { currentMetrics })), 'metrics')).toEqual([
      ['Metric', 'Current', 'Target'],
      ['cpu, % of request', '0% (1m)', '50%'],
      ['memory, average per Pod', '4Mi', '100Mi'],
      ['cpu of container app, % of request', '3% (2m)', '60%'],
      ['requests, average per Pod', '12', '1k'],
      ['hits on Ingress main', '7', '10'],
      ['queue (external), average per Pod', '5', '30'],
      ['queue (external)', '41', '40'],
    ]);
  });

  it('says why it does not scale, and calls a count and a reading it could not make not known', () => {
    const message = 'the HPA was unable to compute the replica count: failed to get cpu utilization';
    const overview = pageOf(autoscaler([cpu], {
      desiredReplicas: 0,
      currentReplicas: 2,
      currentMetrics: null,
      conditions: [{ type: 'AbleToScale', status: 'True' }, { type: 'ScalingActive', status: 'False', reason: 'FailedGetResourceMetric', message }],
    }));
    expect(overview.state?.word).toBe('Unable to scale');
    expect(facts(overview)).toEqual(['Deployment/web', '2', '8', '2', 'Not known']);
    expect(tableOf(overview, 'metrics')?.[1]).toEqual(['cpu, % of request', 'Not known', '50%']);
    expect(overview.conditions[1]).toMatchObject({ role: 'attention', reason: 'FailedGetResourceMetric', message });
    // The Conditions card cuts a long message to one line: the Details say it whole.
    expect(rowOf(overview, 'Why it does not scale')).toBe(message);
  });

  it('knows no count before the controller has reported, and none of a target it cannot read', () => {
    expect(facts(pageOf(autoscaler([cpu]))).slice(3)).toEqual(['Not known', 'Not known']);
    const missing = autoscaler([cpu], { desiredReplicas: 0, currentReplicas: 0, conditions: [{ type: 'AbleToScale', status: 'False', reason: 'FailedGetScale' }] });
    expect(facts(pageOf(missing)).slice(3)).toEqual(['Not known', 'Not known']);
  });

  it('says zero replicas of a target that was scaled to zero', () => {
    const idle = autoscaler([cpu], { desiredReplicas: 0, conditions: [{ type: 'AbleToScale', status: 'True' }, { type: 'ScalingActive', status: 'False', reason: 'ScalingDisabled' }] });
    expect(facts(pageOf(idle)).slice(3)).toEqual(['0', '0']);
  });

  it.each(objects.map((object) => [idOf(object), object] as const))('draws %s of the cluster', (_id, object) => {
    expect(() => pageOf(object)).not.toThrow();
  });

  it('is the page `horizontalpodautoscaler`, by namespace and name, with Delete', () => {
    expect(horizontalPodAutoscalerDefinition.detail).toMatchObject({ page: 'horizontalpodautoscaler', identity: ['namespace', 'name'], overview: horizontalPodAutoscalerOverview, hostDelete: true });
  });
});
