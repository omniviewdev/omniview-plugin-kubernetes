import { describe, expect, it } from 'vitest';

import { podSpecOf } from './object';
import { budgetOf, qosOf, quantityText, resourcesOf, scalesOf } from './resources';
import { containerNamed, labPod, labTemplate, ORACLE, oracleQos, oracleSpec } from './testing';

// What the containers of a Pod ask for and are held to, as amounts on a scale: the QoS class the kubelet gives it (held to the class a real API server computed for 60 Pods), a container's request and limit for each resource, the one scale a
// resource is drawn on across the containers, and what the Pod as a whole holds while it runs, with the peak of its init containers.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
// The API server gives a Pod the requests of the limits that state none; the template of a workload keeps what its author wrote.
const TEMPLATE = podSpecOf(labTemplate('Deployment'));
const spec = (value: Record<string, unknown>) => podSpecOf(value);
const MI = 1024 ** 2;

describe('the QoS class of a Pod', () => {
  it.each(ORACLE.map((pod) => [pod.name, pod] as const))('is the one the API server computed for %s', (_name, pod) => {
    expect(qosOf(podSpecOf(oracleSpec(pod)))).toBe(oracleQos(pod));
  });

  it('is Burstable for the lab\'s Pod, whose init containers and sidecar ask for less than they are held to', () => {
    expect(qosOf(SHOWCASE)).toBe('Burstable');
  });
});

describe('what a container asks for and is held to', () => {
  const api = resourcesOf(containerNamed(SHOWCASE, 'api'));
  const byKey = (key: string) => api.find((resource) => resource.key === key);

  it('is each resource it states, processor first, then memory, then storage, then the rest by name', () => {
    expect(api.map((resource) => resource.key)).toEqual(['cpu', 'memory', 'ephemeral-storage']);
    const rest = resourcesOf(containerNamed(spec({ containers: [{ name: 'c', resources: { requests: { 'nvidia.com/gpu': '1', 'hugepages-2Mi': '4Mi', memory: '1Gi', cpu: '1' }, limits: { 'nvidia.com/gpu': '1', 'hugepages-2Mi': '4Mi' } } }] }), 'c'));
    expect(rest.map((resource) => resource.key)).toEqual(['cpu', 'memory', 'hugepages-2Mi', 'nvidia.com/gpu']);
  });

  it('is its request and its limit in cores or bytes, and the words of them on one line: the request, a slash, the limit', () => {
    expect(byKey('cpu')).toMatchObject({ label: 'CPU', unit: 'cores', request: 0.1, limit: 0.5, defaulted: false, valueText: '100 mCPU / 500 mCPU' });
    expect(byKey('memory')).toMatchObject({ label: 'Memory', unit: 'bytes', request: 64 * MI, limit: 128 * MI, valueText: '64 MiB / 128 MiB' });
  });

  it('has a dash for the limit it does not have, which leaves the amount open', () => {
    expect(byKey('ephemeral-storage')).toMatchObject({ label: 'Storage', unit: 'bytes', request: 100 * MI, limit: undefined, valueText: '100 MiB / —' });
  });

  it('is asked for by the limit when a template states a limit and no request, which is what the API server does to a Pod, and says so; a Pod already has the request', () => {
    const proxy = resourcesOf(containerNamed(TEMPLATE, 'proxy'));
    expect(proxy.find((resource) => resource.key === 'cpu')).toMatchObject({ request: 0.1, limit: 0.1, defaulted: true, valueText: '100 mCPU / 100 mCPU' });
    expect(resourcesOf(containerNamed(SHOWCASE, 'proxy')).every((resource) => !resource.defaulted)).toBe(true);
    expect(api.every((resource) => !resource.defaulted)).toBe(true);
  });

  it('counts what is not a quantity of a processor or of memory in whole numbers, and names the resource as the platform does', () => {
    const [gpu] = resourcesOf(containerNamed(spec({ containers: [{ name: 'c', resources: { limits: { 'nvidia.com/gpu': '2' } } }] }), 'c'));
    expect(gpu).toMatchObject({ key: 'nvidia.com/gpu', label: 'nvidia.com/gpu', unit: 'count', request: 2, limit: 2, defaulted: true, valueText: '2 / 2' });
  });

  it('says that a change of a resource restarts the container when its resize policy says so', () => {
    expect(byKey('memory')?.restart).toBe(true);
    expect(byKey('cpu')?.restart).toBe(false);
  });

  it('leaves out a resource whose amount is not a quantity, and has none for a container that asks for nothing', () => {
    expect(resourcesOf(containerNamed(spec({ containers: [{ name: 'c', resources: { requests: { cpu: 'plenty' } } }] }), 'c'))).toEqual([]);
    expect(resourcesOf(containerNamed(SHOWCASE, 'debugger'))).toEqual([]);
  });
});

describe('the words of an amount', () => {
  it.each([
    ['cores', 0.25, '250 mCPU'],
    ['cores', 0.001, '1 mCPU'],
    ['cores', 1, '1 core'],
    ['cores', 1.5, '1.5 cores'],
    ['cores', 4, '4 cores'],
    ['bytes', 512 * MI, '512 MiB'],
    ['bytes', 1024 ** 3, '1 GiB'],
    ['bytes', 1536 * MI, '1.5 GiB'],
    ['count', 3, '3'],
  ] as const)('is %s: %d as %s', (unit, value, words) => {
    expect(quantityText(unit, value)).toBe(words);
  });
});

describe('the scale a resource is drawn on', () => {
  it('is the greatest amount of it, request or limit, among all the containers of the Pod, so that bars compare between containers', () => {
    const scales = scalesOf(SHOWCASE);
    expect(scales.get('cpu')).toBe(0.5);
    expect(scales.get('memory')).toBe(256 * MI);
    expect(scales.get('ephemeral-storage')).toBe(100 * MI);
    expect(scales.has('nvidia.com/gpu')).toBe(false);
  });

  it('is a number above zero for every resource that any container states with an amount above zero, and has no entry for the rest', () => {
    const scales = scalesOf(spec({ containers: [{ name: 'a', resources: { requests: { cpu: '0' } } }, { name: 'b' }] }));
    expect(scales.size).toBe(0);
  });
});

describe('what the Pod holds while it runs', () => {
  const peak = ORACLE.find((pod) => pod.name === 'peak-init-sidecars');
  const budget = (resource: string) => budgetOf(podSpecOf(peak === undefined ? undefined : oracleSpec(peak))).find((one) => one.key === resource);

  it('is the request of each container that keeps running, the sidecars first, in the order of the spec', () => {
    expect(budget('cpu')?.parts).toEqual([
      { container: 'side', kind: 'init', value: 0.1, hatch: false },
      { container: 'c', kind: 'regular', value: 0.2, hatch: false },
    ]);
  });

  it('is the greater of what they come to and the peak of the init containers, each counted with the sidecars started before it', () => {
    const cpu = budget('cpu');
    expect(cpu).toMatchObject({ initPeak: 0.6, total: 0.6 });
    expect(budget('memory')).toMatchObject({ initPeak: 250 * MI, total: 250 * MI });
  });

  it('has no peak to draw when the init containers need no more than the containers that keep running', () => {
    const calm = budgetOf(spec({ initContainers: [{ name: 'i', resources: { requests: { cpu: '100m' } } }], containers: [{ name: 'c', resources: { requests: { cpu: '300m' } } }] }));
    expect(calm[0]).toMatchObject({ key: 'cpu', initPeak: undefined, total: 0.3 });
  });

  it('is limited by the sum of the limits when every container that keeps running has one, and open when one has none: the lab\'s, whose init container asks for what the containers\' limits come to', () => {
    const lab = budgetOf(SHOWCASE);
    expect(lab.find((one) => one.key === 'memory')?.limits).toBe((128 + 64 + 64) * MI);
    expect(lab.find((one) => one.key === 'cpu')?.limits).toBeUndefined();
  });

  it('draws a request that a template takes from a limit as one that is derived', () => {
    const cpu = budgetOf(TEMPLATE).find((one) => one.key === 'cpu');
    expect(cpu?.parts.find((part) => part.container === 'proxy')).toMatchObject({ value: 0.1, hatch: true });
    expect(budgetOf(SHOWCASE).find((one) => one.key === 'cpu')?.parts.find((part) => part.container === 'proxy')).toMatchObject({ hatch: false });
  });

  it('adds the overhead of the Pod\'s runtime class, as a part of its own, and counts it in the total', () => {
    const [cpu] = budgetOf(spec({ overhead: { cpu: '250m' }, containers: [{ name: 'c', resources: { requests: { cpu: '500m' } } }] }));
    expect(cpu).toMatchObject({ overhead: 0.25, total: 0.75 });
  });

  it('says the limit and the request that are set for the whole Pod, which hold whatever the containers say', () => {
    const [cpu] = budgetOf(spec({ resources: { requests: { cpu: '2' }, limits: { cpu: '4' } }, containers: [{ name: 'c', resources: { requests: { cpu: '500m' } } }] }));
    expect(cpu).toMatchObject({ podRequest: 2, podLimit: 4 });
  });

  it('is nothing for a Pod that asks for nothing', () => {
    expect(budgetOf(spec({ containers: [{ name: 'c' }] }))).toEqual([]);
  });
});

describe('the limit the Pod is held to, as the kubelet sets it on the Pod\'s cgroup', () => {
  const memory = (value: Record<string, unknown>) => budgetOf(spec(value)).find((one) => one.key === 'memory');
  const held = (size: string, more: Record<string, unknown> = {}) => ({ ...more, resources: { limits: { memory: size } } });

  it('is the sum of the limits of the containers that keep running when no init container needs more', () => {
    expect(memory({ initContainers: [{ name: 'migrate', ...held('64Mi') }], containers: [{ name: 'a', ...held('128Mi') }, { name: 'b', ...held('64Mi') }] })?.limits).toBe(192 * MI);
  });

  it('is the limit of an init container that is above that sum: the Pod has to hold it while it starts', () => {
    expect(memory({ initContainers: [{ name: 'migrate', ...held('512Mi') }], containers: [{ name: 'a', ...held('128Mi') }, { name: 'b', ...held('64Mi') }] })?.limits).toBe(512 * MI);
  });

  it('counts an init container with the limits of the sidecars started before it, which keep running beside it', () => {
    const side = { name: 'side', restartPolicy: 'Always', ...held('64Mi') };
    expect(memory({ initContainers: [side, { name: 'migrate', ...held('256Mi') }], containers: [{ name: 'a', ...held('128Mi') }] })?.limits).toBe(320 * MI);
    expect(memory({ initContainers: [{ name: 'migrate', ...held('256Mi') }, side], containers: [{ name: 'a', ...held('128Mi') }] })?.limits).toBe(256 * MI);
  });

  it('is not set when an init container has none: the kubelet sets no limit on the Pod then, whatever the containers say', () => {
    const found = memory({ initContainers: [{ name: 'wait-for-db' }], containers: [{ name: 'a', ...held('128Mi') }, { name: 'b', ...held('128Mi') }] });
    expect(found?.limits).toBeUndefined();
    expect(found?.valueText).toBe('256 MiB / —');
  });

  it('is not set when a container has none, and a limit of zero is none', () => {
    expect(memory({ containers: [{ name: 'a', ...held('128Mi') }, { name: 'b', resources: { requests: { memory: '64Mi' } } }] })?.limits).toBeUndefined();
    expect(memory({ containers: [{ name: 'a', ...held('128Mi') }, { name: 'b', ...held('0') }] })?.limits).toBeUndefined();
  });

  it('is the limit the Pod states for itself in the words beside the bar, which hold over what the containers say', () => {
    const stated = memory({ resources: { limits: { memory: '256Mi' } }, containers: [{ name: 'a', resources: { requests: { memory: '64Mi' } } }] });
    expect(stated).toMatchObject({ podLimit: 256 * MI, limits: undefined, valueText: '64 MiB / 256 MiB' });
    const both = memory({ resources: { limits: { memory: '512Mi' } }, containers: [{ name: 'a', ...held('128Mi') }] });
    expect(both).toMatchObject({ podLimit: 512 * MI, limits: 128 * MI, valueText: '128 MiB / 512 MiB' });
  });
});

describe('the scales and the budget of a spec', () => {
  it('are worked out once for a spec: the panel of each container draws its bars on the scales of the Pod, and a spec that is the same has the answer that is the same', () => {
    expect(scalesOf(SHOWCASE)).toBe(scalesOf(SHOWCASE));
    expect(budgetOf(SHOWCASE)).toBe(budgetOf(SHOWCASE));
    expect(scalesOf(spec({ containers: [{ name: 'c', resources: { requests: { cpu: '1' } } }] }))).not.toBe(scalesOf(spec({ containers: [{ name: 'c', resources: { requests: { cpu: '1' } } }] })));
  });
});
