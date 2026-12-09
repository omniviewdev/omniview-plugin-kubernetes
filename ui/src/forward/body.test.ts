import { jsonToValue } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { forwardBody, serviceSelects, workloadSelects } from './body';

// What a forward sends the host of a record, and what it reads of one to say whether the host's forwarder can use it. The forwarder of the workloads takes the Pods from the selector in the body, which the reference does not carry; the host takes at
// most 64 KiB of a body, and a Deployment's can pass it.

const META = { name: 'cart-api', namespace: 'checkout' };

/** What the host takes of a body: 64 KiB as the JSON it is sent as (`PortForwardRequestV1`). */
const HOST_BOUND = 64 * 1024;

const deployment = (spec: Record<string, unknown>) => hostRecord({ metadata: META, spec }, undefined, 'k8s:apps/deployments');
const service = (spec: Record<string, unknown>) => hostRecord({ metadata: META, spec }, undefined, 'k8s:/services');

describe('forwardBody: what the host is sent of a record', () => {
  it('holds the identity, the selector and the ports, each as the record holds it, and nothing else: no uid, kind or apiVersion for the reference to disagree with', () => {
    const record = hostRecord(
      {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { ...META, uid: 'u-1', resourceVersion: '77', labels: { app: 'cart-api' }, managedFields: [{ manager: 'kubectl' }] },
        spec: { type: 'ClusterIP', clusterIP: '10.0.0.7', selector: { app: 'cart-api' }, ports: [{ name: 'http', protocol: 'TCP', port: 80, targetPort: 'http-web' }, { port: 443, targetPort: 8443 }] },
        status: { loadBalancer: {} },
      },
      undefined,
      'k8s:/services',
    );
    expect(forwardBody(record)).toEqual(
      jsonToValue({
        metadata: META,
        spec: { selector: { app: 'cart-api' }, ports: [{ name: 'http', protocol: 'TCP', port: 80, targetPort: 'http-web' }, { port: 443, targetPort: 8443 }] },
      }),
    );
  });

  it('leaves out the template of a workload, which is most of its body, with its environment: a Deployment\'s can pass the 64 KiB the host takes', () => {
    const env = Array.from({ length: 2000 }, (_, index) => ({ name: `VARIABLE_${String(index)}`, value: 'v'.repeat(100) }));
    const record = deployment({ replicas: 2, selector: { matchLabels: { app: 'cart-api' } }, template: { spec: { containers: [{ name: 'app', image: 'cart:1', env }] } } });
    expect(JSON.stringify(record.record.body).length).toBeGreaterThan(HOST_BOUND);
    const body = forwardBody(record);
    expect(body).toEqual(jsonToValue({ metadata: META, spec: { selector: { matchLabels: { app: 'cart-api' } } } }));
    expect(JSON.stringify(body).length).toBeLessThan(1024);
  });

  it('leaves out what the record does not hold, and is a body of the same shape for a record of another shape: never an error', () => {
    expect(forwardBody(deployment({}))).toEqual(jsonToValue({ metadata: META, spec: {} }));
    expect(forwardBody(hostRecord('not an object'))).toEqual(jsonToValue({ metadata: {}, spec: {} }));
    expect(forwardBody(hostRecord(null))).toEqual(jsonToValue({ metadata: {}, spec: {} }));
  });
});

describe('workloadSelects: whether a workload\'s selector finds Pods by labels, where its forwarder reads them', () => {
  it('does for a selector of matchLabels', () => {
    expect(workloadSelects(deployment({ selector: { matchLabels: { app: 'cart-api' } } }))).toBe(true);
    expect(workloadSelects(deployment({ selector: { matchLabels: { app: 'cart-api' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['web'] }] } }))).toBe(true);
  });

  it.each([
    ['no selector', {}],
    ['a selector of matchExpressions alone, which the forwarder refuses', { selector: { matchExpressions: [{ key: 'tier', operator: 'In', values: ['web'] }] } }],
    ['no labels to match', { selector: { matchLabels: {} } }],
    ['labels whose values are not text: the forwarder takes only text', { selector: { matchLabels: { replicas: 3, ready: true } } }],
    ['a selector that is not a document', { selector: 'app=cart-api' }],
    ['a service\'s plain map of labels, which a workload\'s forwarder does not read', { selector: { app: 'cart-api' } }],
  ])('does not for %s', (_, spec) => {
    expect(workloadSelects(deployment(spec))).toBe(false);
  });
});

describe('serviceSelects: whether a Service\'s selector finds Pods by labels, where its forwarder reads them', () => {
  it('does for a selector that is a map of labels', () => {
    expect(serviceSelects(service({ selector: { app: 'cart-api' } }))).toBe(true);
    expect(serviceSelects(service({ selector: { app: 'cart-api', tier: 'web' } }))).toBe(true);
  });

  it.each([
    ['no selector: an ExternalName Service, or one whose endpoints are kept by hand', { type: 'ExternalName', externalName: 'db.example.com' }],
    ['no labels to match: the forwarder would take any Pod of the namespace', { selector: {} }],
    ['labels whose values are not text', { selector: { replicas: 3 } }],
    ['a selector that is not a document', { selector: 'app=cart-api' }],
    ['a workload\'s selector, which a Service\'s forwarder does not read', { selector: { matchLabels: { app: 'cart-api' } } }],
  ])('does not for %s', (_, spec) => {
    expect(serviceSelects(service(spec))).toBe(false);
  });
});
