import { exactBody } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { nodeDefinition } from '../../nodes/definition';
import { priorityClassDefinition } from '../../priorityclasses/definition';
import { hostRecord } from '../../testing';

import { readOnlyReason } from './readOnly';

const reason = (metadata: object, kindRule?: (name: string) => string | undefined) =>
  readOnlyReason(exactBody(hostRecord({ metadata: JSON.parse(JSON.stringify({ name: 'web', namespace: 'shop', ...metadata })) }).record), kindRule);

describe('what makes an object read-only', () => {
  it('leaves an object a person made editable', () => {
    expect(reason({ labels: { app: 'web' } })).toBeUndefined();
    expect(reason({ ownerReferences: [{ kind: 'Thing', name: 'x', controller: false }] })).toBeUndefined();
    expect(reason({ labels: { 'app.kubernetes.io/managed-by': 'kubectl' } })).toBeUndefined();
  });

  it.each([
    [{ ownerReferences: [{ kind: 'Deployment', name: 'api', controller: true }] }, 'Deployment api controls this object. Change that Deployment instead.'],
    [{ namespace: 'kube-system' }, 'This object is in kube-system, a namespace of the control plane.'],
    [{ namespace: 'kube-node-lease' }, 'This object is in kube-node-lease, a namespace of the control plane.'],
    [{ name: 'system:basic-user' }, 'Kubernetes made this object for its own parts.'],
    [{ labels: { 'kubernetes.io/bootstrapping': 'rbac-defaults' } }, 'Kubernetes made this object for its own parts.'],
    [{ labels: { 'app.kubernetes.io/managed-by': 'Helm' } }, 'Helm manages this object. Change it there.'],
    [{ labels: { 'endpoints.kubernetes.io/managed-by': 'endpoint-controller' } }, 'The cluster writes this object from its Service.'],
    [{ labels: { 'endpointslice.kubernetes.io/managed-by': 'endpointslice-controller.k8s.io' } }, 'The cluster writes this object from its Service.'],
  ])('says why for %j', (metadata, words) => {
    expect(reason(metadata)).toBe(words);
  });

  it('asks the kind for what only the kind knows: a Node, and the PriorityClasses of the cluster', () => {
    expect(reason({ name: 'worker', namespace: null }, nodeDefinition.detail?.readOnly)).toMatch(/Node/);
    expect(reason({ name: 'system-node-critical', namespace: null }, priorityClassDefinition.detail?.readOnly)).toMatch(/PriorityClass/);
    expect(reason({ name: 'batch', namespace: null }, priorityClassDefinition.detail?.readOnly)).toBeUndefined();
  });
});
