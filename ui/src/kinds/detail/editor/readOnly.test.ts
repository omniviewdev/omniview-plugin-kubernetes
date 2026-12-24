import { describe, expect, it } from 'vitest';

import { KINDS } from '../../index';
import { nodeDefinition } from '../../nodes/definition';
import { priorityClassDefinition } from '../../priorityclasses/definition';

import { writeRule, type KindReadOnly } from './readOnly';

const rule = (metadata: object, kindRule?: KindReadOnly, rest: object = {}) =>
  writeRule({ ...rest, metadata: { name: 'web', namespace: 'shop', ...metadata } }, kindRule);

describe('what may be written', () => {
  it('leaves an object a person made editable, with no warning', () => {
    for (const metadata of [{ labels: { app: 'web' } }, { ownerReferences: [{ kind: 'Thing', name: 'x', controller: false }] }, { labels: { 'app.kubernetes.io/managed-by': 'kubectl' } }]) {
      expect(rule(metadata)).toEqual({});
    }
  });

  it.each([
    [{ ownerReferences: [{ kind: 'Deployment', name: 'api', controller: true }] }, 'Deployment api controls this object. Change that Deployment instead.'],
    [{ namespace: 'kube-system', ownerReferences: [{ kind: 'Node', name: 'cp', controller: true }] }, 'This is a static Pod, made from a file on Node cp. Change that file instead.'],
    [{ name: 'system:basic-user' }, 'Kubernetes made this object and keeps it.'],
    [{ name: 'cluster-admin', labels: { 'kubernetes.io/bootstrapping': 'rbac-defaults' } }, 'Kubernetes made this object and keeps it.'],
    [{ name: 'view', namespace: undefined, labels: { 'kubernetes.io/bootstrapping': 'rbac-defaults' } }, 'Kubernetes made this role for people to use and writes its rules itself. To add to it, make a ClusterRole with the label rbac.authorization.k8s.io/aggregate-to-view: "true".'],
    [{ labels: { 'endpoints.kubernetes.io/managed-by': 'endpoint-controller' } }, 'The cluster writes this object from its Service.'],
    [{ labels: { 'endpointslice.kubernetes.io/managed-by': 'endpointslice-controller.k8s.io' } }, 'The cluster writes this object from its Service.'],
  ])('is read-only, with the words why, for %j', (metadata, words) => {
    expect(rule(metadata).locked).toBe(words);
  });

  it('is read-only for an immutable object', () => {
    expect(rule({}, undefined, { immutable: true }).locked).toBe('This object is immutable: it cannot be changed after it is made.');
  });

  it.each([
    [{ labels: { 'app.kubernetes.io/managed-by': 'Helm' } }, 'Helm manages this object. The next Helm upgrade may undo your change.'],
    [{ annotations: { 'meta.helm.sh/release-name': 'shop' } }, 'Helm manages this object. The next Helm upgrade may undo your change.'],
    [{ labels: { 'argocd.argoproj.io/instance': 'shop' } }, 'Argo CD manages this object. The next Argo CD sync may undo your change.'],
    [{ labels: { 'kustomize.toolkit.fluxcd.io/name': 'shop' } }, 'Flux manages this object. The next Flux sync may undo your change.'],
    [{ labels: { 'app.kubernetes.io/managed-by': 'Helm', 'helm.toolkit.fluxcd.io/name': 'shop' } }, 'Flux manages this object. The next Flux sync may undo your change.'],
    [{ namespace: 'kube-node-lease' }, 'This object is in kube-node-lease, a namespace of the control plane. A wrong change here can break the cluster.'],
  ])('warns and does not lock for %j', (metadata, warning) => {
    expect(rule(metadata)).toEqual({ warning });
  });

  it('reads only what the cluster and its drivers report about themselves', () => {
    const reported = ['ComponentStatus', 'CSINode', 'CSIStorageCapacity', 'VolumeAttachment'];
    const read = KINDS.filter(({ kind }) => reported.includes(kind)).map(({ kind, detail }) => [kind, rule({ name: 'x' }, detail?.readOnly).locked !== undefined]);
    expect(Object.fromEntries(read)).toEqual(Object.fromEntries(reported.map((kind) => [kind, true])));
  });

  it('asks the kind for what only the kind knows: a Node, and the PriorityClasses of the cluster', () => {
    expect(rule({ name: 'worker' }, nodeDefinition.detail?.readOnly).locked).toMatch(/Node/);
    expect(rule({ name: 'system-node-critical' }, priorityClassDefinition.detail?.readOnly).locked).toMatch(/PriorityClass/);
    expect(rule({ name: 'batch' }, priorityClassDefinition.detail?.readOnly)).toEqual({});
  });
});
