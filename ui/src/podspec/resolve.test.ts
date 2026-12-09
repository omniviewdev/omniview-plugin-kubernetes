import { describe, expect, it } from 'vitest';

import { MASK } from '../kinds/detail/metadata';
import { toPodDetail } from '../pod/data/object';

import { containerNamed } from './testing';
import { podSpecOf } from './object';
import { expand, resolveField, resolveResource, type Referent } from './resolve';

// Where a spec refers to something the platform fills in (a field of the Pod, a limit of the container, the value of another variable), the page says what the reference comes to wherever the spec's own words can say it, and says what it cannot know in
// the one way it cannot: a Pod that has not been given the field, a template whose Pods will each have their own. The answers are one module's, so every place that refers (the environment, the files of a downward API volume) says the same.

const pod: Referent = {
  mode: 'pod',
  pod: toPodDetail({
    metadata: { name: 'web-1', namespace: 'shop', uid: 'u-1', labels: { app: 'web', tier: 'front' }, annotations: { 'cv1/owner': 'shop', 'cv1/api-token': 'sentinel-annotation' } },
    spec: { nodeName: 'n1', serviceAccountName: 'deployer', containers: [] },
    status: { hostIP: '192.168.1.5', hostIPs: [{ ip: '192.168.1.5' }, { ip: 'fd00::5' }], podIP: '10.1.2.3', podIPs: [{ ip: '10.1.2.3' }] },
  }),
};

const template = (more: Partial<Extract<Referent, { mode: 'template' }>> = {}): Referent => ({
  mode: 'template',
  spec: podSpecOf({ serviceAccountName: 'deployer', containers: [] }),
  namespace: 'shop',
  labels: { app: 'web' },
  annotations: { 'cv1/owner': 'shop', 'cv1/api-token': 'sentinel-annotation' },
  ...more,
});

describe('a field of the Pod', () => {
  it.each([
    ['metadata.name', 'web-1'],
    ['metadata.namespace', 'shop'],
    ['metadata.uid', 'u-1'],
    ['spec.nodeName', 'n1'],
    ['spec.serviceAccountName', 'deployer'],
    ['status.hostIP', '192.168.1.5'],
    ['status.hostIPs', '192.168.1.5,fd00::5'],
    ['status.podIP', '10.1.2.3'],
    ['status.podIPs', '10.1.2.3'],
    ["metadata.labels['app']", 'web'],
    ["metadata.annotations['cv1/owner']", 'shop'],
  ])('is what the Pod holds: %s', (path, text) => {
    expect(resolveField(pod, path)).toEqual({ kind: 'text', text });
  });

  it('is every label of the Pod, one to a line and sorted, as the downward API writes them', () => {
    expect(resolveField(pod, 'metadata.labels')).toEqual({ kind: 'text', text: 'app="web"\ntier="front"' });
  });

  it('is the mask for an annotation that can hold a credential, whose value is never in the data, and the mask in the line of it among the whole', () => {
    expect(resolveField(pod, "metadata.annotations['cv1/api-token']")).toEqual({ kind: 'masked' });
    const all = resolveField(pod, 'metadata.annotations');
    expect(all).toEqual({ kind: 'text', text: `cv1/api-token="${MASK}"\ncv1/owner="shop"` });
  });

  it('is not assigned where the Pod has not been given it yet: no value, which is not an empty one', () => {
    const waiting: Referent = { mode: 'pod', pod: toPodDetail({ metadata: { name: 'web-1' }, spec: { containers: [] }, status: {} }) };
    expect(resolveField(waiting, 'status.podIP')).toEqual({ kind: 'unassigned' });
    expect(resolveField(waiting, 'spec.nodeName')).toEqual({ kind: 'unassigned' });
    expect(resolveField(pod, "metadata.labels['nope']")).toEqual({ kind: 'unassigned' });
  });
});

describe('a field of the template of a workload', () => {
  it.each([
    ['metadata.namespace', 'shop'],
    ['spec.serviceAccountName', 'deployer'],
    ["metadata.labels['app']", 'web'],
    ["metadata.annotations['cv1/owner']", 'shop'],
  ])('is what the template says, which every Pod it makes is given: %s', (path, text) => {
    expect(resolveField(template(), path)).toEqual({ kind: 'text', text });
  });

  it.each(['metadata.name', 'metadata.uid', 'spec.nodeName', 'status.hostIP', 'status.hostIPs', 'status.podIP', 'status.podIPs'])('is each Pod\'s own, and the template cannot say it: %s', (path) => {
    expect(resolveField(template(), path)).toEqual({ kind: 'per-pod' });
  });

  it('is each Pod\'s own for a label or an annotation the template does not say, which a controller or a webhook may add, and for the whole of them', () => {
    expect(resolveField(template(), "metadata.labels['pod-template-hash']")).toEqual({ kind: 'per-pod' });
    expect(resolveField(template(), "metadata.annotations['nope']")).toEqual({ kind: 'per-pod' });
    expect(resolveField(template(), 'metadata.labels')).toEqual({ kind: 'per-pod' });
    expect(resolveField(template(), 'metadata.annotations')).toEqual({ kind: 'per-pod' });
  });

  it('is each Pod\'s own for the account and the namespace the template does not name', () => {
    expect(resolveField(template({ namespace: undefined }), 'metadata.namespace')).toEqual({ kind: 'per-pod' });
    expect(resolveField(template({ spec: podSpecOf({ containers: [] }) }), 'spec.serviceAccountName')).toEqual({ kind: 'per-pod' });
  });

  it('is the mask for an annotation that can hold a credential', () => {
    expect(resolveField(template(), "metadata.annotations['cv1/api-token']")).toEqual({ kind: 'masked' });
  });
});

describe('a resource of a container', () => {
  const spec = podSpecOf({
    containers: [
      { name: 'c', resources: { requests: { cpu: '250m', memory: '64Mi' }, limits: { memory: '128Mi', 'ephemeral-storage': '1Gi' } } },
      { name: 'other', resources: { limits: { cpu: '2' } } },
    ],
  });
  const container = containerNamed(spec, 'c');
  const of = (resource: string, divisor?: string, containerName?: string) => resolveResource(spec, container, { resource, ...(divisor === undefined ? {} : { divisor }), ...(containerName === undefined ? {} : { containerName }) });

  it('is its quantity divided by the divisor and rounded up, in the unit of the divisor: the processor in thousandths of a core, everything else in whole units', () => {
    expect(of('requests.cpu', '1m')).toEqual({ kind: 'text', text: '250' });
    expect(of('requests.cpu')).toEqual({ kind: 'text', text: '1' });
    expect(of('limits.memory', '1Mi')).toEqual({ kind: 'text', text: '128' });
    expect(of('limits.memory')).toEqual({ kind: 'text', text: '134217728' });
    expect(of('limits.ephemeral-storage', '1Gi')).toEqual({ kind: 'text', text: '1' });
  });

  it('is what the node can give for a limit that is not set, and the limit for a request that is not set, and 0 where there is neither', () => {
    expect(of('limits.cpu')).toEqual({ kind: 'text', text: 'Node allocatable' });
    expect(of('requests.memory', '1Mi')).toEqual({ kind: 'text', text: '64' });
    expect(of('requests.hugepages-2Mi')).toEqual({ kind: 'text', text: '0' });
  });

  it('is of the container the reference names, and unknown for one the spec does not have', () => {
    expect(of('limits.cpu', '1m', 'other')).toEqual({ kind: 'text', text: '2000' });
    expect(of('limits.memory', '1Mi', 'nobody')).toEqual({ kind: 'unknown' });
  });

  it('is unknown for a resource that is not of the form kind.name and for a quantity or a divisor that is not one', () => {
    expect(of('memory')).toEqual({ kind: 'unknown' });
    expect(of('limits.memory', 'lots')).toEqual({ kind: 'unknown' });
  });
});

describe('the references of a value to the variables defined before it', () => {
  const scope = (entries: Record<string, string | undefined>): ReadonlyMap<string, string | undefined> => new Map(Object.entries(entries));

  it('are what the variable holds, where it is known, in the place of the reference', () => {
    const expanded = expand('postgres://$(DB_USER)@$(DB_HOST):5432/shop', scope({ DB_USER: 'shop', DB_HOST: 'db' }));
    expect(expanded.text).toBe('postgres://shop@db:5432/shop');
    expect(expanded.parts).toEqual([
      { kind: 'text', text: 'postgres://' },
      { kind: 'ref', name: 'DB_USER', defined: true, resolved: 'shop' },
      { kind: 'text', text: '@' },
      { kind: 'ref', name: 'DB_HOST', defined: true, resolved: 'db' },
      { kind: 'text', text: ':5432/shop' },
    ]);
  });

  it('are left as they stand where the variable is defined and its value cannot be known (a Secret\'s key, a field a template cannot answer): the whole value cannot be known then either', () => {
    const expanded = expand('http://$(POD_IP):3000/$(NAME)', scope({ POD_IP: undefined, NAME: 'x' }));
    expect(expanded.text).toBeUndefined();
    expect(expanded.parts).toEqual([
      { kind: 'text', text: 'http://' },
      { kind: 'ref', name: 'POD_IP', defined: true, resolved: undefined },
      { kind: 'text', text: ':3000/' },
      { kind: 'ref', name: 'NAME', defined: true, resolved: 'x' },
    ]);
  });

  it('are left as they were written where the name is defined nowhere before the value, as the kubelet leaves them', () => {
    const expanded = expand('$(LATER)/x', scope({}));
    expect(expanded.text).toBe('$(LATER)/x');
    expect(expanded.parts).toEqual([{ kind: 'ref', name: 'LATER', defined: false, resolved: undefined }, { kind: 'text', text: '/x' }]);
  });

  it('are not references where they are escaped: two dollar signs are one, and a bracket that is never closed is text', () => {
    expect(expand('$$(NOT_A_REFERENCE) and $(OPEN', scope({ NOT_A_REFERENCE: 'x' })).text).toBe('$(NOT_A_REFERENCE) and $(OPEN');
  });

  it('are a value with no reference that is its own text, and an empty one is the empty text', () => {
    expect(expand('plain', scope({})).text).toBe('plain');
    expect(expand('', scope({}))).toEqual({ parts: [], text: '' });
  });

  it('keep the lines of the value they stand in, so a reference to a value of several lines makes a value of several', () => {
    expect(expand('a=$(MULTI)', scope({ MULTI: 'one\ntwo' })).text).toBe('a=one\ntwo');
  });
});
