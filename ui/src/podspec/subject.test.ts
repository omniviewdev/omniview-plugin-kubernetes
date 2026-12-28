import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import { podSpecOf } from './object';
import { containerCountOf, namespaceOf, specOf, type PodSpecSubject } from './subject';
import { labPod, labTemplate } from './testing';

// What the Containers tab is of: a Pod or the template of a workload, read the same way by every model and view, and the number of containers it says on its tab.

describe('the number of containers of a spec', () => {
  it('counts the containers of every kind: the init containers, the containers and the debug containers', () => {
    expect(containerCountOf(toPodDetail(labPod('showcase')).spec)).toBe(5);
    expect(containerCountOf(podSpecOf(labTemplate('Deployment')))).toBe(4);
  });

  it('is zero for a spec whose lists are empty, and says no number for one that holds no list at all', () => {
    expect(containerCountOf(podSpecOf({ containers: [] }))).toBe(0);
    expect(containerCountOf(podSpecOf({}))).toBeUndefined();
  });

  it('counts the lists a spec holds when it holds only some of them', () => {
    expect(containerCountOf(podSpecOf({ initContainers: [{ name: 'a' }, { name: 'b' }] }))).toBe(2);
  });
});

describe('the spec and the namespace of a subject', () => {
  const pod: PodSpecSubject = { mode: 'pod', pod: toPodDetail(labPod('showcase')), addressKey: undefined };
  const template: PodSpecSubject = { mode: 'template', spec: podSpecOf(labTemplate('Deployment')), labels: {}, annotations: {}, namespace: 'cv1', addressKey: undefined, selector: undefined };

  it('are the Pod\'s own for a Pod and the template\'s for a workload', () => {
    expect(specOf(pod).containers?.map((container) => container.name)).toEqual(['api', 'worker']);
    expect(namespaceOf(pod)).toBe('cv1');
    expect(specOf(template).containers?.map((container) => container.name)).toEqual(['api', 'worker']);
    expect(namespaceOf(template)).toBe('cv1');
  });
});
