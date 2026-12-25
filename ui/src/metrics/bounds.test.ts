import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { podBound } from './bounds';

// What a Pod's usage is a share of, from its object.

const pod = (spec: object) => hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec });
const limited = (cpu: string, extra: object = {}) => ({ resources: { limits: { cpu } }, ...extra });

describe("the bound of a Pod's usage", () => {
  it('counts the app containers and the sidecars, and no init container that ends before they run', () => {
    const record = pod({ containers: [limited('200m')], initContainers: [limited('2'), limited('100m', { restartPolicy: 'Always' })] });

    expect(podBound(record, 'cpu')).toEqual({ value: expect.closeTo(0.3), words: 'the limit' });
  });

  it('takes a limit of 0 as no limit, of one container or of the whole Pod', () => {
    const requests = { resources: { requests: { cpu: '100m' }, limits: { cpu: '0' } } };

    expect(podBound(pod({ containers: [requests] }), 'cpu')).toEqual({ value: 0.1, words: 'the request' });
    expect(podBound(pod({ containers: [requests, limited('200m', { name: 'proxy' })] }), 'cpu')?.words).not.toBe('the limit');
    expect(podBound(pod({ resources: { limits: { cpu: '0' } }, containers: [limited('200m')] }), 'cpu')).toBeUndefined();
  });
});
