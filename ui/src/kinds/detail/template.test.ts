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

  it.each(CONTROLLERS)('carries the key of the %s\'s visual in the window\'s store, so that its containers are parts of it and wear what the store holds for them', (kind, definition) => {
    const record = recordOf(kind, labController(kind));
    expect(readerOf(definition)(record).addressKey).toBe(record.addressKey);
  });

  it.each([
    ['Deployment', { matchLabels: { workload: 'deployment' }, matchExpressions: [] }],
    ['StatefulSet', { matchLabels: { workload: 'statefulset' }, matchExpressions: [] }],
    ['DaemonSet', { matchLabels: { workload: 'daemonset' }, matchExpressions: [] }],
    ['ReplicaSet', { matchLabels: { workload: 'replicaset' }, matchExpressions: [] }],
  ] as const)('gives the selector a %s finds its Pods by', (kind, selector) => {
    const definition = CONTROLLERS.find(([each]) => each === kind)?.[1];
    expect(definition && readerOf(definition)(recordOf(kind, labController(kind))).selector).toEqual(selector);
  });

  it('gives the generated selector of a Job, and none for a CronJob, which selects nothing: the Jobs it makes have their own', () => {
    expect(readerOf(jobDefinition)(recordOf('Job', labController('Job'))).selector?.matchLabels).toEqual({ 'batch.kubernetes.io/controller-uid': expect.any(String) });
    expect(readerOf(cronJobDefinition)(recordOf('CronJob', labController('CronJob'))).selector).toBeUndefined();
  });

  it('keeps the expressions of a selector, with their operators and their values', () => {
    const body = { metadata: { name: 'web', namespace: 'prod' }, spec: { selector: { matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['front', 'edge'] }, { key: 'canary', operator: 'DoesNotExist' }] }, template: { spec: { containers: [{ name: 'web' }] } } } };
    expect(readerOf(deploymentDefinition)(recordOf('Deployment', body)).selector).toEqual({
      matchLabels: { app: 'web' },
      matchExpressions: [{ key: 'tier', operator: 'In', values: ['front', 'edge'] }, { key: 'canary', operator: 'DoesNotExist', values: undefined }],
    });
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
    expect(subject.selector).toBeUndefined();
  });

  it('is the capability of the six workloads that make Pods and of no other kind: the Pod\'s own page and every other kind have none', () => {
    expect(KINDS.filter((kind) => kind.detail?.podTemplate !== undefined).map((kind) => kind.kind).sort()).toEqual(CONTROLLERS.map(([kind]) => kind).sort());
  });
});
