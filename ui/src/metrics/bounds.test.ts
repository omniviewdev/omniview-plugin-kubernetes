import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { podReferences, podUnbounded } from './bounds';

// What a Pod's usage is a share of, from its object.

const pod = (spec: object) => hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec });
const limited = (cpu: string, extra: object = {}) => ({ resources: { limits: { cpu } }, ...extra });

describe("what a Pod's usage is read against", () => {
  it('says that requests and limits are not known where the containers are not there to say', () => {
    expect(podUnbounded(hostRecord({ metadata: { name: 'web' }, spec: {} }), 'cpu')).toBe('Requests and limits are not known.');
  });

  it('counts the app containers and the sidecars, and no init container that ends before they run', () => {
    const record = pod({ containers: [limited('200m')], initContainers: [limited('2'), limited('100m', { restartPolicy: 'Always' })] });

    expect(podReferences(record, 'cpu')).toEqual([{ role: 'ceiling', name: 'Limit', value: expect.closeTo(0.3) }]);
  });

  it('takes a limit of 0 as no limit, of one container or of the whole Pod', () => {
    const requests = { resources: { requests: { cpu: '100m' }, limits: { cpu: '0' } } };
    const request = { role: 'target', name: 'Request', value: 0.1 };

    expect(podReferences(pod({ containers: [requests] }), 'cpu')).toEqual([request]);
    expect(podReferences(pod({ containers: [requests, limited('200m', { name: 'proxy' })] }), 'cpu').map(({ role }) => role)).not.toContain('ceiling');
    expect(podReferences(pod({ resources: { limits: { cpu: '0' } }, containers: [limited('200m')] }), 'cpu')).toEqual([]);
  });
});
