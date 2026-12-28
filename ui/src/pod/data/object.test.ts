import { describe, expect, it } from 'vitest';

import { labPod } from '../../podspec/testing';

import { toPodDetail } from './object';

// What a Pod's status says of each container and of the Pod, beside what its spec says, for the Containers tab: as the lab's real Pod holds them, each kept only when it has the type the API gives it.

const showcase = toPodDetail(labPod('showcase'));
const status = (name: string) => showcase.status.containerStatuses?.find((candidate) => candidate.name === name);

describe('the status of a container', () => {
  it('says the image the runtime pulled and the digest it resolved it to', () => {
    expect(status('api')).toMatchObject({ image: 'docker.io/library/busybox:1.37.0', imageID: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as unknown });
  });

  it('says the user the runtime started it as, with its groups', () => {
    expect(status('api')?.user).toEqual({ uid: 1001, gid: 3000, supplementalGroups: [2000, 3000, 4000] });
  });

  it('says what it was allowed and what it is held to now', () => {
    expect(status('api')?.allocatedResources).toEqual({ cpu: '100m', 'ephemeral-storage': '100Mi', memory: '64Mi' });
    expect(status('api')?.resources).toEqual({ requests: { cpu: '100m', 'ephemeral-storage': '100Mi', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' } });
  });

  it('says how each of its mounts was made, read-only recursively or not', () => {
    expect(status('api')?.volumeMounts).toContainEqual({ name: 'config', mountPath: '/etc/app', readOnly: true, recursiveReadOnly: 'Disabled' });
    expect(status('api')?.volumeMounts?.find((mount) => mount.name === 'www')).toEqual({ name: 'www', mountPath: '/www', readOnly: undefined, recursiveReadOnly: undefined });
  });

  it('is found for an init container and for a debug container as it is for a container', () => {
    expect(showcase.status.initContainerStatuses?.map((one) => [one.name, one.started])).toEqual([['migrate', false], ['proxy', true]]);
    expect(showcase.status.ephemeralContainerStatuses?.map((one) => one.name)).toEqual(['debugger']);
  });
});

describe('the status of the Pod', () => {
  it('says the addresses of the Pod and of its node, one for each family', () => {
    expect(showcase.status.podIPs).toEqual([{ ip: expect.stringMatching(/^10\./) as unknown }]);
    expect(showcase.status.hostIPs).toEqual([{ ip: expect.stringMatching(/^\d+\.\d+\.\d+\.\d+$/) as unknown }]);
    expect(showcase.status.qosClass).toBe('Burstable');
  });

  it('names the node a Pod that is not yet placed is nominated for, and says nothing of a Pod that is', () => {
    expect(toPodDetail({ spec: { containers: [] }, status: { phase: 'Pending', nominatedNodeName: 'big-node' } }).status.nominatedNodeName).toBe('big-node');
    expect(showcase.status.nominatedNodeName).toBeUndefined();
  });

  it('has the node the Pod runs on in its spec, with the rest of what a template says', () => {
    expect(showcase.spec.nodeName).toBeTypeOf('string');
    expect(showcase.spec.containers).toHaveLength(2);
    expect(showcase.spec.tolerations.length).toBeGreaterThan(0);
  });
});
