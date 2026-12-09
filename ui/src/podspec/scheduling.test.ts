import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import { podSpecOf } from './object';
import { placementOf, placementIsEmpty } from './scheduling';
import { labPod } from './testing';

// Where a Pod may run and why it did not: the node selector, the affinities (what the Pod must have beside it and what it prefers, with the weight of each preference), the spread across a topology, the taints it tolerates, its priority and its
// scheduler. Each requirement is one short phrase of the key, the operator and the values; the tolerations every Pod is given are not shown.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const place = (spec: Record<string, unknown>) => placementOf(podSpecOf(spec));

describe('the placement of the lab\'s Pod', () => {
  const placement = placementOf(SHOWCASE, toPodDetail(labPod('showcase')));

  it('is the node it runs on, and the node selector as one phrase for each label', () => {
    expect(placement.node).toBe('cv1-lab-control-plane');
    expect(placement.selector).toEqual(['kubernetes.io/os = linux']);
  });

  it('is the node affinity it requires, as alternatives of requirements, and the one it prefers, with its weight', () => {
    expect(placement.required).toEqual([['kubernetes.io/arch ∈ arm64, amd64']]);
    expect(placement.preferred).toEqual([{ weight: 80, requirements: ['kubernetes.io/hostname'] }]);
  });

  it('is the Pods it keeps apart from, by topology, with the weight of the preference', () => {
    expect(placement.apart).toEqual([{ selector: ['app = showcase'], topology: 'kubernetes.io/hostname', required: false, weight: 50, namespaces: [] }]);
    expect(placement.together).toEqual([]);
  });

  it('is its spread, soft where the Pod may be placed anyway', () => {
    expect(placement.spread).toEqual([{ topology: 'kubernetes.io/hostname', skew: 1, hard: false, selector: ['app = showcase'], minDomains: undefined }]);
  });

  it('is the taints it tolerates, without the two that every Pod is given', () => {
    expect(placement.tolerations).toEqual(['dedicated = shop : NoSchedule', 'spot : NoExecute · 5 min']);
  });

  it('is its priority, with the class it is from and the preemption it gives up', () => {
    expect(placement.priority).toEqual({ name: 'cv1-high', value: 1000, preemption: 'Never' });
    expect(placement.scheduler).toBeUndefined();
    expect(placement.gates).toEqual([]);
    expect(placement.unscheduled).toBeUndefined();
  });
});

describe('a requirement', () => {
  it.each([
    ['In with one value is an equality', [{ key: 'zone', operator: 'In', values: ['a'] }], ['zone = a']],
    ['In with several values is a membership', [{ key: 'zone', operator: 'In', values: ['a', 'b'] }], ['zone ∈ a, b']],
    ['NotIn is a non-membership', [{ key: 'zone', operator: 'NotIn', values: ['a', 'b'] }], ['zone ∉ a, b']],
    ['NotIn with one value is an inequality', [{ key: 'zone', operator: 'NotIn', values: ['a'] }], ['zone ≠ a']],
    ['Exists is the key alone', [{ key: 'gpu', operator: 'Exists' }], ['gpu']],
    ['DoesNotExist negates the key', [{ key: 'gpu', operator: 'DoesNotExist' }], ['no gpu']],
    ['Gt and Lt compare', [{ key: 'cores', operator: 'Gt', values: ['4'] }, { key: 'age', operator: 'Lt', values: ['9'] }], ['cores > 4', 'age < 9']],
  ])('%s', (_what, matchExpressions, phrases) => {
    expect(place({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions }] } } } }).required).toEqual([phrases]);
  });

  it('joins what a term of node affinity needs with its fields, and keeps the terms apart: any one of them will do', () => {
    const { required } = place({
      affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'a', operator: 'Exists' }], matchFields: [{ key: 'metadata.name', operator: 'In', values: ['n1'] }] }, { matchExpressions: [{ key: 'b', operator: 'Exists' }] }] } } },
    });
    expect(required).toEqual([['a', 'metadata.name = n1'], ['b']]);
  });
});

describe('the Pods a Pod wants beside it', () => {
  it('are the labels of the selector and the topology they must share, required or preferred with a weight, and the namespaces they are searched in', () => {
    const { together, apart } = place({
      affinity: {
        podAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { app: 'cache' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['a', 'b'] }] }, topologyKey: 'topology.kubernetes.io/zone', namespaces: ['shop'] }],
          preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 20, podAffinityTerm: { labelSelector: { matchLabels: { app: 'db' } }, topologyKey: 'kubernetes.io/hostname' } }],
        },
        podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { app: 'api' } }, topologyKey: 'kubernetes.io/hostname' }] },
      },
    });
    expect(together).toEqual([
      { selector: ['app = cache', 'tier ∈ a, b'], topology: 'topology.kubernetes.io/zone', required: true, weight: undefined, namespaces: ['shop'] },
      { selector: ['app = db'], topology: 'kubernetes.io/hostname', required: false, weight: 20, namespaces: [] },
    ]);
    expect(apart).toEqual([{ selector: ['app = api'], topology: 'kubernetes.io/hostname', required: true, weight: undefined, namespaces: [] }]);
  });
});

describe('the spread of a Pod across a topology', () => {
  it('is hard when the Pod is not placed where it would go past the skew, and soft when it is placed anyway', () => {
    const { spread } = place({
      topologySpreadConstraints: [
        { maxSkew: 2, topologyKey: 'zone', whenUnsatisfiable: 'DoNotSchedule', labelSelector: { matchLabels: { app: 'x' } }, minDomains: 3 },
        { maxSkew: 1, topologyKey: 'node', whenUnsatisfiable: 'ScheduleAnyway' },
      ],
    });
    expect(spread).toEqual([
      { topology: 'zone', skew: 2, hard: true, selector: ['app = x'], minDomains: 3 },
      { topology: 'node', skew: 1, hard: false, selector: [], minDomains: undefined },
    ]);
  });
});

describe('the taints a Pod tolerates', () => {
  it.each([
    ['a taint with a value', { key: 'dedicated', operator: 'Equal', value: 'shop', effect: 'NoSchedule' }, 'dedicated = shop : NoSchedule'],
    ['a taint with no value', { key: 'spot', operator: 'Exists', effect: 'NoExecute' }, 'spot : NoExecute'],
    ['a taint for a time', { key: 'spot', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 90 }, 'spot : NoExecute · 1 min 30 s'],
    ['a taint of any effect', { key: 'dedicated', operator: 'Equal', value: 'shop' }, 'dedicated = shop'],
    ['every taint', { operator: 'Exists' }, 'everything'],
    ['a key with no operator, which is Equal', { key: 'k', value: 'v', effect: 'NoSchedule' }, 'k = v : NoSchedule'],
  ])('is %s', (_what, toleration, phrase) => {
    expect(place({ tolerations: [toleration] }).tolerations).toEqual([phrase]);
  });

  it('are not shown when they are the ones the platform gives every Pod, and are when they differ from them in anything', () => {
    const { tolerations } = place({
      tolerations: [
        { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
        { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
        { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 60 },
        { key: 'node.kubernetes.io/disk-pressure', operator: 'Exists', effect: 'NoSchedule' },
      ],
    });
    expect(tolerations).toEqual(['node.kubernetes.io/not-ready : NoExecute · 1 min', 'node.kubernetes.io/disk-pressure : NoSchedule']);
  });
});

describe('what places a Pod besides its affinity', () => {
  it('is a priority with the class that gives it, with no word of the preemption unless the Pod gives it up, and a priority of zero is no priority', () => {
    expect(place({ priorityClassName: 'high', priority: 1000 }).priority).toEqual({ name: 'high', value: 1000, preemption: undefined });
    expect(place({ priority: 0 }).priority).toBeUndefined();
    expect(place({ priority: 5, preemptionPolicy: 'Never' }).priority).toEqual({ name: undefined, value: 5, preemption: 'Never' });
  });

  it('is a scheduler that is not the default one, a runtime class and the gates the Pod waits behind', () => {
    const placement = place({ schedulerName: 'batch', runtimeClassName: 'gvisor', schedulingGates: [{ name: 'quota' }] });
    expect([placement.scheduler, placement.runtime, placement.gates]).toEqual(['batch', 'gvisor', ['quota']]);
    expect(place({ schedulerName: 'default-scheduler' }).scheduler).toBeUndefined();
  });

  it('is the scheduler\'s own message for a Pod that no node would take, and nothing for one that was placed', () => {
    const waiting = toPodDetail({
      spec: { containers: [] },
      status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/1 nodes are available: 1 Insufficient cpu.' }] },
    });
    expect(placementOf(waiting.spec, waiting).unscheduled).toBe('0/1 nodes are available: 1 Insufficient cpu.');
    expect(placementOf(SHOWCASE, toPodDetail(labPod('showcase'))).unscheduled).toBeUndefined();
  });
});

describe('a placement that says nothing', () => {
  it('is empty for a template that places its Pods nowhere in particular, and is not for one that does', () => {
    expect(placementIsEmpty(placementOf(podSpecOf({ containers: [{ name: 'c' }] })))).toBe(true);
    expect(placementIsEmpty(placementOf(SHOWCASE))).toBe(false);
    expect(placementIsEmpty(place({ nodeSelector: { a: 'b' } }))).toBe(false);
    expect(placementIsEmpty(place({ tolerations: [{ key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 }] }))).toBe(true);
  });
});
