import { describe, expect, it } from 'vitest';

import { configurationOf } from './configuration';
import { podSpecOf } from './object';
import { labPod } from './testing';

// The ConfigMaps and the Secrets that the containers of a Pod read, by container: which variables of the environment an object gives (by name, or all of its keys), where a container mounts it, and which Pod pulls its images with it. The generated token volume every Pod
// has is not a thing the Pod reads: it is not here. Pure and time-free.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const showcase = configurationOf(SHOWCASE, 'cv1');
const objectOf = (id: string) => showcase.objects.find((object) => object.id === id);
const usesOf = (id: string, container: string) => objectOf(id)?.uses.get(container);

describe('what the containers of the lab\'s Pod read', () => {
  it('is each ConfigMap, then each Secret, by name, that any container reads, and not the token volume of the Pod', () => {
    expect(showcase.objects.map((object) => object.id)).toEqual(['ConfigMap:app-config', 'ConfigMap:app-settings', 'ConfigMap:flags', 'Secret:absent-secret', 'Secret:api-tls', 'Secret:app-db']);
    expect(objectOf('ConfigMap:app-config')?.ref).toEqual({ group: '', kind: 'ConfigMap', name: 'app-config', namespace: 'cv1' });
    expect(objectOf('Secret:app-db')?.ref).toEqual({ group: '', kind: 'Secret', name: 'app-db', namespace: 'cv1' });
  });

  it('is the containers that read one, in the order of the list of the tab: the init containers, then the containers', () => {
    expect(showcase.containers).toEqual(['init:migrate', 'regular:api']);
  });

  it('counts the variables an object gives by name, and says an object whose every key is a variable with the prefix it gives them', () => {
    expect(usesOf('Secret:app-db', 'init:migrate')).toEqual([{ kind: 'env', variables: 1 }]);
    expect(usesOf('Secret:app-db', 'regular:api')).toEqual([{ kind: 'env', variables: 2 }]);
    expect(usesOf('ConfigMap:flags', 'regular:api')).toEqual([{ kind: 'env', variables: 1 }, { kind: 'envFrom', prefix: 'FLAG_', optional: false }]);
    expect(usesOf('Secret:absent-secret', 'regular:api')).toEqual([{ kind: 'envFrom', prefix: undefined, optional: true }]);
  });

  it('says where a container mounts an object, after how it reads it for its environment', () => {
    expect(usesOf('ConfigMap:app-config', 'regular:api')).toEqual([{ kind: 'envFrom', prefix: undefined, optional: false }, { kind: 'mount', paths: ['/etc/app'] }]);
    expect(usesOf('Secret:api-tls', 'regular:api')).toEqual([{ kind: 'mount', paths: ['/etc/tls/tls.crt'] }]);
  });

  it('has no use for a container that does not read the object', () => {
    expect(usesOf('ConfigMap:app-config', 'init:migrate')).toBeUndefined();
    expect(usesOf('Secret:app-db', 'regular:worker')).toBeUndefined();
  });
});

describe('the other ways a container reads an object', () => {
  const model = (spec: Record<string, unknown>) => configurationOf(podSpecOf(spec), 'ns');

  it('is the Secret a Pod pulls its images with, for every container: each pulls one', () => {
    const { objects, containers } = model({ imagePullSecrets: [{ name: 'registry' }], initContainers: [{ name: 'i' }], containers: [{ name: 'a' }, { name: 'b' }], ephemeralContainers: [{ name: 'd' }] });
    expect(objects).toHaveLength(1);
    expect(objects[0]?.id).toBe('Secret:registry');
    expect([...(objects[0]?.uses ?? new Map())]).toEqual([['init:i', [{ kind: 'pull' }]], ['regular:a', [{ kind: 'pull' }]], ['regular:b', [{ kind: 'pull' }]], ['ephemeral:d', [{ kind: 'pull' }]]]);
    expect(containers).toEqual(['init:i', 'regular:a', 'regular:b', 'ephemeral:d']);
  });

  it('is every object a projected volume projects, each mounted at the path of the one mount', () => {
    const { objects } = model({
      volumes: [{ name: 'bundle', projected: { sources: [{ configMap: { name: 'ca' } }, { secret: { name: 'key' } }, { serviceAccountToken: { path: 'token' } }] } }],
      containers: [{ name: 'a', volumeMounts: [{ name: 'bundle', mountPath: '/etc/bundle' }] }],
    });
    expect(objects.map((object) => [object.id, object.uses.get('regular:a')])).toEqual([['ConfigMap:ca', [{ kind: 'mount', paths: ['/etc/bundle'] }]], ['Secret:key', [{ kind: 'mount', paths: ['/etc/bundle'] }]]]);
  });

  it('is each place a container mounts the volume of an object, in the order of its mounts', () => {
    const { objects } = model({
      volumes: [{ name: 'config', configMap: { name: 'app' } }],
      containers: [{ name: 'a', volumeMounts: [{ name: 'config', mountPath: '/b' }, { name: 'config', mountPath: '/a', subPath: 'x' }] }],
    });
    expect(objects[0]?.uses.get('regular:a')).toEqual([{ kind: 'mount', paths: ['/b', '/a'] }]);
  });

  it('is the object of a volume that a container mounts, and not one that nothing mounts', () => {
    const { objects } = model({ volumes: [{ name: 'config', configMap: { name: 'app' } }], containers: [{ name: 'a' }] });
    expect(objects).toEqual([]);
  });

  it('has no namespace for the objects of a spec that says none', () => {
    const { objects } = configurationOf(podSpecOf({ containers: [{ name: 'a', envFrom: [{ configMapRef: { name: 'app' } }] }] }), undefined);
    expect(objects[0]?.ref).toEqual({ group: '', kind: 'ConfigMap', name: 'app', namespace: undefined });
  });

  it('has nothing for a spec that reads no object', () => {
    expect(model({ containers: [{ name: 'a', env: [{ name: 'X', value: '1' }] }] })).toEqual({ objects: [], containers: [] });
  });
});
