import { describe, expect, it } from 'vitest';

import { decodeNamespaceSummary } from './summary';

// What the page of a Namespace accepts of the backend's answer: the shape the Go side declares, or a failed read. An answer that contradicts itself is never drawn as a page of zeros.

const answer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  namespace: 'shop',
  counts: [{ type: 'k8s:/pods', kind: 'Pod', state: 'ok', count: 12, atLeast: false }, { type: 'k8s:/secrets', kind: 'Secret', state: 'forbidden', atLeast: false }],
  workloads: { state: 'ok', evaluated: 3, truncated: false, omitted: 0, failing: [{ type: 'k8s:apps/deployments', kind: 'Deployment', name: 'api', severity: 'failing', reason: 'Unavailable', message: '0 of 2 replicas available' }] },
  quotas: { state: 'ok', items: [{ name: 'compute', scopes: [], resources: [{ name: 'pods', hard: '10', used: '4', ratio: 0.4 }, { name: 'count/jobs', hard: '0', used: '0' }] }] },
  limitRanges: { state: 'ok', items: [{ name: 'defaults', limits: [{ type: 'Container', max: { cpu: '1' }, default: { cpu: '200m' } }] }] },
  ...over,
});

describe('the summary of a Namespace', () => {
  it('reads what the backend answers, keeping a quota that allows none without a ratio and a kind that was not read without a count', () => {
    const summary = decodeNamespaceSummary(answer());
    expect(summary.counts).toEqual([
      { type: 'k8s:/pods', kind: 'Pod', state: 'ok', count: 12, atLeast: false },
      { type: 'k8s:/secrets', kind: 'Secret', state: 'forbidden', atLeast: false },
    ]);
    expect(summary.quotas.items[0]?.resources).toEqual([{ name: 'pods', hard: '10', used: '4', ratio: 0.4 }, { name: 'count/jobs', hard: '0', used: '0' }]);
    expect(summary.limitRanges.items[0]?.limits).toEqual([{ type: 'Container', max: { cpu: '1' }, default: { cpu: '200m' } }]);
    expect(summary.workloads.failing[0]).toMatchObject({ kind: 'Deployment', name: 'api', severity: 'failing' });
  });

  it.each([
    ['a body that is not an object', 'nope'],
    ['no workloads', answer({ workloads: undefined })],
    ['a part with a state of its own making', answer({ quotas: { state: 'maybe', items: [] } })],
    ['a kind that was read and has no count', answer({ counts: [{ type: 'k8s:/pods', kind: 'Pod', state: 'ok', atLeast: false }] })],
    ['a count for a kind that was not read', answer({ counts: [{ type: 'k8s:/pods', kind: 'Pod', state: 'forbidden', count: 0, atLeast: false }] })],
    ['a count that is not a whole number', answer({ counts: [{ type: 'k8s:/pods', kind: 'Pod', state: 'ok', count: 1.5, atLeast: false }] })],
    ['a severity that is neither', answer({ workloads: { state: 'ok', evaluated: 1, truncated: false, omitted: 0, failing: [{ type: 't', kind: 'Pod', name: 'a', severity: 'meh', reason: '', message: '' }] } })],
    ['a ratio that is negative', answer({ quotas: { state: 'ok', items: [{ name: 'q', scopes: [], resources: [{ name: 'pods', hard: '1', used: '1', ratio: -1 }] }] } })],
    ['a bound that is not text', answer({ limitRanges: { state: 'ok', items: [{ name: 'l', limits: [{ type: 'Pod', max: { cpu: 1 } }] }] } })],
  ])('refuses %s', (_, value) => {
    expect(() => decodeNamespaceSummary(value)).toThrow(TypeError);
  });
});
