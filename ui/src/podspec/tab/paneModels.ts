import type { MatrixHeader } from '@omniviewdev/kit';

import type { ContainerStatusDetail } from '../../pod/data/object';
import { entryIdOf, type ContainerKind } from '../containers';
import { envModel, platformSets, type EnvModel, type ReferencedObjects } from '../env';
import { runtimeFacts, type FactRow } from '../facts';
import { mountsOf, type MountsModel } from '../mounts';
import { portsOf, type PortRow } from '../ports';
import { lifecycleOf, type LifecycleModel } from '../probes';
import { qosOfSubject, resourcesOf, scalesOf, type ContainerResource, type Qos } from '../resources';
import { podSecurity, type PodSecurity } from '../security';
import { namespaceOf, referentOf, specOf, type PodSpecSubject } from '../subject';
import { listedOf, type Listed } from '../switcher';

import { containerHeaders } from './containerHeaders';

// What the panel of one container draws, made for a subject, a container and the objects its environment reads: once for them, and not for each render. A key typed in the search of the environment, the tick of a clock and a read of the objects again draw
// the panel again, and none of them reads the spec again. Pure and time-free.

export type PaneModels = {
  readonly listed: Listed;
  /** Where the objects the variables name live. */
  readonly namespace: string | undefined;
  readonly environment: EnvModel;
  /** The names of the variables the container runs with: a reference to one of them in its command line is a button. */
  readonly variables: ReadonlySet<string>;
  /** Whether the platform may set a variable of this name: a reference to it in the command line is neither a button nor left as written. */
  readonly platform: (name: string) => boolean;
  readonly resources: readonly ContainerResource[];
  readonly scales: ReadonlyMap<string, number>;
  readonly qos: { readonly qos: Qos; readonly derived: boolean };
  readonly ports: readonly PortRow[];
  readonly lifecycle: readonly LifecycleModel[];
  /** When the current run of the container began, while it is running and has not started (its startup probe has not passed): the moment that Start has a line at, counted by the clock of the section. Not a clock: the instant. */
  readonly waitingSince: number | undefined;
  readonly mounts: MountsModel;
  /** How the Pod is secured, whose containers hold this one's, and the containers as the names of a matrix: the section of the container is this one's checks and the Pod's own, as one checklist. */
  readonly security: PodSecurity;
  readonly containers: ReadonlyMap<string, MatrixHeader>;
  /** The id of this container's entry in the tab: which of the containers the section of its security is of. */
  readonly entry: string;
  readonly runtime: readonly FactRow[];
};

/** When the container's current run began, as epoch milliseconds: what the platform says of a container that is running, and nothing for a template and for a container that is not (a restart is another run). */
const startedAtOf = (status: ContainerStatusDetail | undefined): number | undefined => {
  const at = Date.parse(status?.state?.running?.startedAt ?? '');
  return Number.isNaN(at) ? undefined : at;
};

/** The models of the container of this kind and name, or none when the subject has no such container (it is gone). */
export function paneModelsOf(subject: PodSpecSubject, kind: ContainerKind, name: string, objects: ReferencedObjects): PaneModels | undefined {
  const listed = listedOf(subject, kind).find(({ spec: candidate }) => candidate.name === name);
  if (listed === undefined) {
    return undefined;
  }

  const { spec: container, status } = listed;
  const spec = specOf(subject);
  const namespace = namespaceOf(subject);
  const environment = envModel({ container, spec, pod: subject.mode === 'pod' ? subject.pod : undefined, template: subject.mode === 'template' ? subject : undefined, objects, startedAt: startedAtOf(status) });
  return {
    listed,
    namespace,
    environment,
    variables: new Set(environment.rows.map((row) => row.name)),
    platform: (variable) => platformSets(variable, spec),
    resources: resourcesOf(container),
    scales: scalesOf(spec),
    qos: qosOfSubject(subject),
    ports: portsOf(container, spec),
    lifecycle: lifecycleOf(container, spec, { stopSignal: status?.stopSignal }),
    waitingSince: status?.started === false ? startedAtOf(status) : undefined,
    mounts: mountsOf(spec, container, kind, namespace, { objects, referent: referentOf(subject) }),
    security: podSecurity(spec),
    containers: containerHeaders(subject),
    entry: entryIdOf(kind, name),
    runtime: runtimeFacts(container, status),
  };
}
