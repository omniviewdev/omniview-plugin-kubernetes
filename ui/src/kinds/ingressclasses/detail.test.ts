import { describe, expect, it } from 'vitest';

import { rowOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { ingressClassDefinition } from './definition';
import { ingressClassOverview } from './detail';

// The page of an IngressClass: the controller that serves it, whether it is the cluster's default, and the object its parameters name.

const record = (object: unknown) => hostRecord(object, undefined, ingressClassDefinition.type);
const klass = (metadata: unknown, spec: unknown) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: { name: 'nginx', ...(metadata as object) }, spec });

describe('the Details of an IngressClass', () => {
  it('say the controller, and the default class only when the annotation makes it one', () => {
    const plain = ingressClassOverview(record(klass({}, { controller: 'k8s.io/ingress-nginx' })));
    expect(rowOf(plain, 'Controller')).toBe('k8s.io/ingress-nginx');
    expect(rowOf(plain, 'Default class')).toBeUndefined();
    expect(rowOf(ingressClassOverview(record(klass({ annotations: { 'ingressclass.kubernetes.io/is-default-class': 'true' } }, { controller: 'x' }))), 'Default class')).toBe('Yes');
    expect(rowOf(ingressClassOverview(record(klass({ annotations: { 'ingressclass.kubernetes.io/is-default-class': 'false' } }, { controller: 'x' }))), 'Default class')).toBeUndefined();
  });

  it('say the parameters by kind and name, with the namespace when the reference is namespaced', () => {
    const cluster = ingressClassOverview(record(klass({}, { controller: 'x', parameters: { apiGroup: 'example.com', kind: 'Params', name: 'cfg', scope: 'Cluster' } })));
    expect(rowOf(cluster, 'Parameters')).toBe('Params cfg');
    expect(cluster.details.find((fact) => fact.id === 'parameters')?.value).toMatchObject({ tip: 'API group example.com' });
    expect(rowOf(ingressClassOverview(record(klass({}, { controller: 'x', parameters: { kind: 'Params', name: 'cfg', scope: 'Namespace', namespace: 'ops' } }))), 'Parameters')).toBe('Params ops/cfg');
    expect(rowOf(ingressClassOverview(record(klass({}, { controller: 'x', parameters: { kind: 'Params' } }))), 'Parameters')).toBeUndefined();
  });

  it('have no namespace on its page and no state', () => {
    expect(ingressClassOverview(record(klass({}, { controller: 'x' }))).state).toBeUndefined();
  });
});
