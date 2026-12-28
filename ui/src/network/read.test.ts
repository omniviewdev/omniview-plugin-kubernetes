import { describe, expect, it } from 'vitest';

import { decodeServiceEndpoints } from './read';

// What the page makes of the backend's answer: each part is kept only when it has the shape the backend gives it, and an answer that has not is no answer (a failed read), never a part of one with a made-up zero.

const endpoints = { state: 'ok', total: 3, ready: 2, notReady: 1, terminating: 0, slices: 1, truncated: false };

describe('the answer for a Service', () => {
  it('has the counts of its endpoints', () => {
    expect(decodeServiceEndpoints({ endpoints })).toEqual({ endpoints: { state: 'ok', total: 3, ready: 2, notReady: 1, terminating: 0, slices: 1, truncated: false } });
  });

  it('keeps a part the credential may not list as a refusal with no count', () => {
    expect(decodeServiceEndpoints({ endpoints: { state: 'forbidden' } })).toEqual({ endpoints: { state: 'forbidden' } });
    expect(decodeServiceEndpoints({ endpoints: { state: 'failed' } })).toEqual({ endpoints: { state: 'failed' } });
  });

  it('reads counts that come as the text of an int64', () => {
    expect(decodeServiceEndpoints({ endpoints: { ...endpoints, total: '3', slices: '1' } })?.endpoints).toMatchObject({ total: 3, slices: 1 });
  });

  it.each([
    ['no answer', undefined],
    ['an answer that is not an object', 'ok'],
    ['no endpoints', {}],
    ['a count that is negative', { endpoints: { ...endpoints, ready: -1 } }],
    ['a count that is not a number', { endpoints: { ...endpoints, notReady: 'many' } }],
    ['a part with a state of its own', { endpoints: { ...endpoints, state: 'maybe' } }],
  ])('is not an answer for %s', (_, answer) => {
    expect(decodeServiceEndpoints(answer)).toBeUndefined();
  });
});
