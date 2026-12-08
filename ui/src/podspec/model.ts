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

/** The tables of a workload's template: `namespace` is where the objects its volumes name live, which is the workload's own. */
export function podSpecModel(spec: PodSpecDetail, namespace: string | undefined): PodSpecModel {
  return {
    containers: containerRowsOf(spec.containers, 'regular'),
    initContainers: containerRowsOf(spec.initContainers, 'init'),
    debugContainers: containerRowsOf(spec.ephemeralContainers, 'ephemeral'),
    volumes: volumesModel(spec, namespace),
  };
}
