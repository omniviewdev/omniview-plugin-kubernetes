import { describe, expect, it } from 'vitest';

import { podSpecOf } from './object';
import { objectReferences } from './references';

// The ConfigMaps and the Secrets a template reads, which the Containers tab reads to say what its variables and its mounts hold: those its containers read a variable from, and those the volumes its containers mount are made of. Pure and time-free.

describe('what a template reads', () => {
  it('is the name of every ConfigMap and Secret that any of its containers reads a variable from, each once and in order', () => {
    const template = podSpecOf({
      initContainers: [{ name: 'i', env: [{ name: 'A', valueFrom: { secretKeyRef: { name: 'z-secret', key: 'k' } } }] }],
      containers: [
        { name: 'a', envFrom: [{ configMapRef: { name: 'b-map' } }, { secretRef: { name: 'a-secret' } }], env: [{ name: 'B', valueFrom: { configMapKeyRef: { name: 'a-map', key: 'k' } } }] },
        { name: 'b', envFrom: [{ configMapRef: { name: 'b-map' } }], env: [{ name: 'C', value: 'inline' }] },
      ],
      ephemeralContainers: [{ name: 'e', env: [{ name: 'D', valueFrom: { secretKeyRef: { name: 'a-secret', key: 'k' } } }] }],
    });
    expect(objectReferences(template)).toEqual({ configMaps: ['a-map', 'b-map'], secrets: ['a-secret', 'z-secret'] });
  });

  it('is nothing for a template that reads no object', () => {
    expect(objectReferences(podSpecOf({ containers: [{ name: 'a', env: [{ name: 'X', value: '1' }] }] }))).toEqual({ configMaps: [], secrets: [] });
    expect(objectReferences(podSpecOf({}))).toEqual({ configMaps: [], secrets: [] });
  });

  it('is the ConfigMap or the Secret that a volume a container mounts is made of, with those of its variables, each once and in order', () => {
    const template = podSpecOf({
      containers: [
        { name: 'a', env: [{ name: 'B', valueFrom: { configMapKeyRef: { name: 'm-map', key: 'k' } } }], volumeMounts: [{ name: 'config', mountPath: '/etc/app' }] },
        { name: 'b', volumeMounts: [{ name: 'tls', mountPath: '/etc/tls', readOnly: true }, { name: 'config', mountPath: '/etc/app2' }] },
      ],
      volumes: [{ name: 'config', configMap: { name: 'a-map' } }, { name: 'tls', secret: { secretName: 'tls-secret' } }, { name: 'scratch', emptyDir: {} }],
    });
    expect(objectReferences(template)).toEqual({ configMaps: ['a-map', 'm-map'], secrets: ['tls-secret'] });
  });

  it('is the ConfigMaps and the Secrets that the sources of a projected volume name', () => {
    const template = podSpecOf({
      containers: [{ name: 'a', volumeMounts: [{ name: 'all', mountPath: '/etc/all' }] }],
      volumes: [{ name: 'all', projected: { sources: [{ configMap: { name: 'p-map' } }, { secret: { name: 'p-secret' } }, { downwardAPI: { items: [] } }, { serviceAccountToken: { path: 'token' } }] } }],
    });
    expect(objectReferences(template)).toEqual({ configMaps: ['p-map'], secrets: ['p-secret'] });
  });

  it('is not what a volume that no container mounts is made of, and not what the token volume every Pod has is made of: neither is on the tab', () => {
    const template = podSpecOf({
      containers: [{ name: 'a', volumeMounts: [{ name: 'kube-api-access-abc12', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true }] }],
      volumes: [
        { name: 'idle', configMap: { name: 'idle-map' } },
        { name: 'kube-api-access-abc12', projected: { sources: [{ serviceAccountToken: { path: 'token' } }, { configMap: { name: 'kube-root-ca.crt' } }] } },
      ],
    });
    expect(objectReferences(template)).toEqual({ configMaps: [], secrets: [] });
  });
});
