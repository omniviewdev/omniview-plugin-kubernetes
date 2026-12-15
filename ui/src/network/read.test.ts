import { describe, expect, it } from 'vitest';

import { decodePolicyPods, decodePods, decodeServiceNetwork } from './read';

// What the page makes of the backend's answers: each part is kept only when it has the shape the backend gives it, and an answer that has not is no answer (a failed read), never a part of one with a made-up zero.

const pod = { name: 'web-a', phase: 'Running', ready: true, containers: '1/1' };
const pods = { state: 'ok', total: 1, ready: 1, truncated: false, items: [pod] };
const endpoints = { state: 'ok', total: 3, ready: 2, notReady: 1, terminating: 0, slices: 1, truncated: false };

describe('the answer for a Service', () => {
  it('has the Pods of its selector and the counts of its endpoints', () => {
    expect(decodeServiceNetwork({ pods, endpoints })).toEqual({ pods: { state: 'ok', total: 1, ready: 1, truncated: false, items: [pod] }, endpoints: { state: 'ok', total: 3, ready: 2, notReady: 1, terminating: 0, slices: 1, truncated: false } });
  });

  it('has no Pods for a Service with no selector, and says so as no part and not as a part of none', () => {
    expect(decodeServiceNetwork({ endpoints })?.pods).toBeUndefined();
  });

  it('keeps a part the credential may not list as a refusal with no count', () => {
    expect(decodeServiceNetwork({ pods: { state: 'forbidden' }, endpoints: { state: 'failed' } })).toEqual({ pods: { state: 'forbidden' }, endpoints: { state: 'failed' } });
  });

  it('reads counts that come as the text of an int64', () => {
    expect(decodeServiceNetwork({ endpoints: { ...endpoints, total: '3', slices: '1' } })?.endpoints).toMatchObject({ total: 3, slices: 1 });
  });

  it.each([
    ['no answer', undefined],
    ['an answer that is not an object', 'ok'],
    ['no endpoints', { pods }],
    ['a count that is negative', { endpoints: { ...endpoints, ready: -1 } }],
    ['a count that is not a number', { endpoints: { ...endpoints, notReady: 'many' } }],
    ['a part with a state of its own', { endpoints: { ...endpoints, state: 'maybe' } }],
    ['a Pod with no phase', { endpoints, pods: { ...pods, items: [{ ...pod, phase: undefined }] } }],
    ['Pods that are not a list', { endpoints, pods: { ...pods, items: 'web-a' } }],
  ])('is not an answer for %s', (_, answer) => {
    expect(decodeServiceNetwork(answer)).toBeUndefined();
  });
});

describe('the answer for a NetworkPolicy', () => {
  it('has the Pods its selector finds', () => {
    expect(decodePolicyPods({ pods })).toEqual({ pods: decodePods(pods) });
  });

  it('is not an answer without them', () => {
    expect(decodePolicyPods({})).toBeUndefined();
    expect(decodePolicyPods({ pods: { state: 'ok' } })).toBeUndefined();
  });
});
