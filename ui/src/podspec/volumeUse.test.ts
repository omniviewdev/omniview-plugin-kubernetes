import { describe, expect, it } from 'vitest';

import { podSpecOf } from './object';
import { labPod } from './testing';
import { volumeUseOf } from './volumeUse';

// The volumes of a Pod by the containers that mount them: where each mounts it and whether it can write there. It is for a Pod whose containers share volumes: where one container alone mounts any, its Mounts say it all. The generated token volume every Pod
// has is not one of its volumes here, as it is not in the table of volumes of the Overview. Pure and time-free.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const showcase = volumeUseOf(SHOWCASE, 'cv1');
const usesOf = (volume: string, container: string) => showcase?.uses.get(volume)?.get(container);

describe('what the containers of the lab\'s Pod mount', () => {
  it('is each volume of the Pod but its token volume, in the order the Pod declares them', () => {
    expect(showcase?.volumes.map((volume) => volume.name)).toEqual(['config', 'tls', 'www', 'scratch', 'logs', 'data']);
    expect(showcase?.volumes.map((volume) => volume.mark.word)).toEqual(['ConfigMap', 'Secret', 'EmptyDir', 'EmptyDir', 'HostPath', 'PVC']);
  });

  it('is the containers that mount a volume, in the order of the list of the tab: the init containers mount none but the token volume, so they are not here', () => {
    expect(showcase?.containers).toEqual(['regular:api', 'regular:worker']);
  });

  it('is each place a container mounts a volume, with whether it can write there and the path inside the volume that it mounts', () => {
    expect(usesOf('config', 'regular:api')).toEqual([{ path: '/etc/app', readOnly: true }]);
    expect(usesOf('tls', 'regular:api')).toEqual([{ path: '/etc/tls/tls.crt', subPath: 'tls.crt', readOnly: true }]);
    expect(usesOf('scratch', 'regular:api')).toEqual([{ path: '/tmp', readOnly: false }]);
    expect(usesOf('scratch', 'regular:worker')).toEqual([{ path: '/tmp', readOnly: false }]);
    expect(usesOf('data', 'regular:worker')).toEqual([{ path: '/var/lib/data', readOnly: false }]);
  });

  it('has no use for a container that does not mount the volume', () => {
    expect(usesOf('config', 'regular:worker')).toBeUndefined();
  });
});

describe('the volumes of a Pod that has little to say of them', () => {
  const two = (mounts: ReadonlyArray<readonly [string, string]>) =>
    volumeUseOf(
      podSpecOf({
        volumes: [{ name: 'a', emptyDir: {} }, { name: 'b', emptyDir: {} }, { name: 'unused', emptyDir: {} }],
        containers: mounts.map(([name, volume]) => ({ name, volumeMounts: [{ name: volume, mountPath: `/${volume}` }] })),
      }),
      'ns',
    );

  it('is nothing when fewer than two containers mount a volume: that container\'s own Mounts say it', () => {
    expect(two([['only', 'a']])).toBeUndefined();
    expect(volumeUseOf(podSpecOf({ volumes: [{ name: 'a', emptyDir: {} }], containers: [{ name: 'x' }, { name: 'y' }] }), 'ns')).toBeUndefined();
  });

  it('is there for two containers that mount volumes, with the volume that nothing mounts as a row of its own', () => {
    const model = two([['x', 'a'], ['y', 'b']]);
    expect(model?.volumes.map((volume) => volume.name)).toEqual(['a', 'b', 'unused']);
    expect(model?.containers).toEqual(['regular:x', 'regular:y']);
    expect(model?.uses.get('unused')).toBeUndefined();
  });

  it('is two uses for a volume that a container mounts twice, in the order of the mounts', () => {
    const model = volumeUseOf(
      podSpecOf({
        volumes: [{ name: 'data', emptyDir: {} }],
        containers: [{ name: 'x', volumeMounts: [{ name: 'data', mountPath: '/b' }, { name: 'data', mountPath: '/a', readOnly: true }] }, { name: 'y', volumeMounts: [{ name: 'data', mountPath: '/c' }] }],
      }),
      'ns',
    );
    expect(model?.uses.get('data')?.get('regular:x')).toEqual([{ path: '/b', readOnly: false }, { path: '/a', readOnly: true }]);
  });

  it('counts a container that mounts a volume as one that mounts, whichever kind it is: an init container and a debug container', () => {
    const model = volumeUseOf(
      podSpecOf({
        volumes: [{ name: 'data', emptyDir: {} }],
        initContainers: [{ name: 'setup', volumeMounts: [{ name: 'data', mountPath: '/data' }] }],
        containers: [{ name: 'x' }],
        ephemeralContainers: [{ name: 'debug', volumeMounts: [{ name: 'data', mountPath: '/data' }] }],
      }),
      'ns',
    );
    expect(model?.containers).toEqual(['init:setup', 'ephemeral:debug']);
  });
});
