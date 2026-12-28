import { containerRowsOf, type ContainerRow } from './containers';
import type { PodSpecDetail } from './object';
import { volumesModel, type VolumesModel } from './volumes';

/**
 * What a template says of its containers and volumes, as the rows of the tables that draw it (`sections.tsx`): the same four lists in a Pod's Overview, where the containers are joined by what the platform says of each,
 * and in a workload's, where they are not. Pure and time-free.
 */
export type PodSpecModel = {
  readonly containers: readonly ContainerRow[];
  readonly initContainers: readonly ContainerRow[];
  readonly debugContainers: readonly ContainerRow[];
  readonly volumes: VolumesModel;
};

/** The tables of a workload's template: `namespace` is where the objects its volumes name live, which is the workload's own, and `addressKey` is its address once the page has read it, which its containers' visuals are keyed by. */
export function podSpecModel(spec: PodSpecDetail, namespace: string | undefined, addressKey?: string): PodSpecModel {
  return {
    containers: containerRowsOf(spec.containers, 'regular', addressKey),
    initContainers: containerRowsOf(spec.initContainers, 'init', addressKey),
    debugContainers: containerRowsOf(spec.ephemeralContainers, 'ephemeral', addressKey),
    volumes: volumesModel(spec, namespace),
  };
}
