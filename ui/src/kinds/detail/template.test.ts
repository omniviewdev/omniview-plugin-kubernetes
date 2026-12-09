import { describe, expect, it } from 'vitest';

import { labController, recordOf, type LabController } from '../../podspec/testing';
import { cronJobDefinition } from '../cronjobs/definition';
import { daemonSetDefinition } from '../daemonsets/definition';
import type { KindDefinition } from '../definition';
import { deploymentDefinition } from '../deployments/definition';
import { KINDS } from '../index';
import { jobDefinition } from '../jobs/definition';
import { replicaSetDefinition } from '../replicasets/definition';
import { statefulSetDefinition } from '../statefulsets/definition';

// What a workload says of the Pods it makes, as the Containers tab reads it: the template of its spec (a CronJob's one level down, in its Job's), the labels and annotations the Pods are made with, and the namespace they are made in. The
// capability is the kind's own (`KindDetail.podTemplate`), so the generic page never names a kind: a kind that makes Pods has it, every other has none.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CONTROLLERS: ReadonlyArray<readonly [LabController, KindDefinition<any>]> = [
  ['Deployment', deploymentDefinition],
  ['StatefulSet', statefulSetDefinition],
  ['DaemonSet', daemonSetDefinition],
  ['ReplicaSet', replicaSetDefinition],
  ['Job', jobDefinition],
  ['CronJob', cronJobDefinition],
];

const readerOf = (definition: KindDefinition<never>) => {
  const read = definition.detail?.podTemplate;
  if (read === undefined) {
    throw new TypeError(`${definition.kind} has no reader of its Pod template`);
  }

  return read;
};

describe('the reader of a workload\'s Pod template', () => {
  it.each(CONTROLLERS)('gives the containers, the labels, the annotations and the namespace of the template of a %s, whichever level of its spec holds it', (kind, definition) => {
    const subject = readerOf(definition)(recordOf(kind, labController(kind)));
    expect(subject.mode).toBe('template');
    expect(subject.spec.initContainers?.map((container) => container.name)).toEqual(['migrate', 'proxy']);
    expect(subject.spec.containers?.map((container) => container.name)).toEqual(['api', 'worker']);
    expect(subject.namespace).toBe('cv1');
    expect(subject.labels).toMatchObject({ app: 'showcase', workload: kind.toLowerCase() });
  });

  it('gives the annotations the Pods are made with, and not the workload\'s own', () => {
    const subject = readerOf(deploymentDefinition)(recordOf('Deployment', labController('Deployment')));
    expect(subject.annotations).toMatchObject({ 'cv1/owner': 'shop' });
    expect(subject.annotations).not.toHaveProperty('deployment.kubernetes.io/revision');
    expect(readerOf(cronJobDefinition)(recordOf('CronJob', labController('CronJob'))).annotations).toEqual({});
  });

  it('folds the claim templates of a StatefulSet into the volumes its containers mount, as its Overview does', () => {
    const subject = readerOf(statefulSetDefinition)(recordOf('StatefulSet', labController('StatefulSet')));
    expect(subject.spec.volumes.map((volume) => volume.name)).toContain('data');
  });

  it('reads a record once: the same record is the same subject, and a record that was updated is read again', () => {
    for (const [kind, definition] of CONTROLLERS) {
      const read = readerOf(definition);
      const record = recordOf(kind, labController(kind));
      expect(read(record)).toBe(read(record));
      expect(read(recordOf(kind, labController(kind)))).not.toBe(read(record));
    }
  });

  it('gives an empty template, and no throw, for a body that is not a workload', () => {
    const subject = readerOf(deploymentDefinition)(recordOf('Deployment', 'not an object'));
    expect(subject.spec.containers).toBeUndefined();
    expect(subject.labels).toEqual({});
    expect(subject.namespace).toBeUndefined();
  });

  it('is the capability of the six workloads that make Pods and of no other kind: the Pod\'s own page and every other kind have none', () => {
    expect(KINDS.filter((kind) => kind.detail?.podTemplate !== undefined).map((kind) => kind.kind).sort()).toEqual(CONTROLLERS.map(([kind]) => kind).sort());
  });
});
