import type { PodDetail } from '../pod/data/object';

import type { PodSpecDetail, StringMap } from './object';

// What the Containers tab is of: a Pod, which holds a spec and what the platform says of it now, or the template of a workload, which holds only what its author wrote. Every model and every view of the tab reads one of the two
// and never asks what kind of object it is.

/** A Pod: its spec and its status, and the key of its visual in the window's store once the page has read it. */
export type PodSubject = {
  readonly mode: 'pod';
  readonly pod: PodDetail;
  readonly addressKey: string | undefined;
};

/** The template of a workload (`spec.template`, and a CronJob's `spec.jobTemplate.spec.template`): its spec, the labels and annotations its Pods are made with, and the namespace they are made in. */
export type TemplateSubject = {
  readonly mode: 'template';
  readonly spec: PodSpecDetail;
  readonly labels: StringMap;
  readonly annotations: StringMap;
  readonly namespace: string | undefined;
};

export type PodSpecSubject = PodSubject | TemplateSubject;

export const specOf = (subject: PodSpecSubject): PodSpecDetail => (subject.mode === 'pod' ? subject.pod.spec : subject.spec);

/** The namespace the objects the Pod's spec names are in: its own. */
export const namespaceOf = (subject: PodSpecSubject): string | undefined => (subject.mode === 'pod' ? subject.pod.metadata.namespace : subject.namespace);

/** How many containers a spec lists, of every kind: the number on the Containers tab. A spec that holds none of the three lists says no number, which a zero would say wrongly. */
export function containerCountOf(spec: PodSpecDetail): number | undefined {
  const lists = [spec.initContainers, spec.containers, spec.ephemeralContainers];
  return lists.every((list) => list === undefined) ? undefined : lists.reduce((sum, list) => sum + (list?.length ?? 0), 0);
}
