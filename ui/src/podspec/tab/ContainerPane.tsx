import type { LinkTarget } from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';
import { useCallback, useState } from 'react';

import type { ObjectRef } from '../../kinds/detail/overview';
import { PART_CATEGORY } from '../../pod/overview/model';
import { entryIdOf, type ContainerKind } from '../containers';
import { envModel, type EnvFilter, type ReferencedObjects } from '../env';
import { runtimeFacts } from '../facts';
import { mountsOf } from '../mounts';
import { portsOf } from '../ports';
import { lifecycleOf } from '../probes';
import { qosOfSubject, resourcesOf, scalesOf } from '../resources';
import { podSecurity } from '../security';
import { namespaceOf, specOf, type PodSpecSubject } from '../subject';
import { listedOf } from '../switcher';

import type { PodPaneActions } from './actions';
import { ContainerHeader } from './ContainerHeader';
import { EnvironmentSection, type EnvFlash } from './sections/EnvironmentSection';
import { LifecycleSection } from './sections/LifecycleSection';
import { MountsSection } from './sections/MountsSection';
import { PortsSection } from './sections/PortsSection';
import { ResourcesSection } from './sections/ResourcesSection';
import { RuntimeSection } from './sections/RuntimeSection';
import { SecuritySection } from './sections/SecuritySection';
import styles from './tab.module.css';

// What the panel says of one container of a Pod, or of its template: the header (what it is, the state it is in, what it runs and the buttons that act on it) and the sections that have something to say, in the order of the design: its resources
// as bars, its ports, its lifecycle as timelines, its environment, its mounts, how it is secured and how it runs. A section the spec says nothing for is not there. The filter of the environment is the panel's, because a reference to a variable in the
// command line sets it.

export type ContainerPaneProps = {
  readonly subject: PodSpecSubject;
  readonly kind: ContainerKind;
  /** The container's name in the spec. */
  readonly name: string;
  readonly objects: ReferencedObjects;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** What the buttons press. A template runs nothing, so it has none whatever it is given. */
  readonly actions?: PodPaneActions | undefined;
};

const NO_FILTER: EnvFilter = { source: null, query: '' };

export function ContainerPane({ subject, kind, name, objects, resolve, actions }: ContainerPaneProps) {
  const [filter, setFilter] = useState<EnvFilter>(NO_FILTER);
  const [flash, setFlash] = useState<EnvFlash | undefined>(undefined);
  // A reference to a variable, wherever it stands (the command line, a value), shows that variable alone and marks its row.
  const onVariable = useCallback((variable: string) => {
    setFilter({ source: null, query: variable });
    setFlash((current) => ({ name: variable, serial: (current?.serial ?? 0) + 1 }));
  }, []);
  const listed = listedOf(subject, kind).find(({ spec: candidate }) => candidate.name === name);
  if (listed === undefined) {
    return null;
  }

  const { spec: container, status, state } = listed;
  const spec = specOf(subject);
  const pod = subject.mode === 'pod' ? subject.pod : undefined;
  const live = subject.mode === 'pod' ? actions : undefined;
  const environment = envModel({ container, spec, pod, objects });
  const security = podSecurity(spec).containers.get(entryIdOf(kind, name));
  const namespace = namespaceOf(subject);
  return (
    <div className={styles.pane}>
      <ContainerHeader
        kind={kind}
        container={container}
        status={status}
        state={state}
        visual={subject.mode === 'pod' && subject.addressKey !== undefined ? resourceVisualKey(subject.addressKey, [PART_CATEGORY[kind], name]) : undefined}
        variables={new Set(environment.rows.map((row) => row.name))}
        onVariable={onVariable}
        logs={live?.logs(name)}
        shell={kind === 'regular' ? live?.shell(name) : undefined}
      />
      <div className={styles.pair}>
        <ResourcesSection model={resourcesOf(container)} scales={scalesOf(spec)} qos={qosOfSubject(subject)} />
        <PortsSection model={portsOf(container, spec)} forward={live === undefined ? undefined : (port) => live.forward(name, port)} />
      </div>
      <LifecycleSection model={lifecycleOf(container, spec, { stopSignal: status?.stopSignal })} />
      <EnvironmentSection model={environment} resolve={resolve} namespace={namespace} filter={filter} onFilter={setFilter} onVariable={onVariable} flash={flash} />
      <MountsSection model={mountsOf(spec, container, kind, namespace)} resolve={resolve} />
      <div className={styles.pair}>
        {security === undefined ? null : <SecuritySection model={security} />}
        <RuntimeSection model={runtimeFacts(container, status)} />
      </div>
    </div>
  );
}
