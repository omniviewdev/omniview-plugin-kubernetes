import { SectionGrid, type LinkTarget, type SectionGridSection } from '@omniviewdev/kit';
import { useCallback, useMemo, useState } from 'react';

import type { ObjectRef } from '../../kinds/detail/overview';
import type { ContainerKind } from '../containers';
import type { EnvFilter, ReferencedObjects } from '../env';
import type { ReadSecret } from '../reveal';
import type { PodSpecSubject } from '../subject';
import { containerVisualKey } from '../visual';

import type { PodPaneActions } from './actions';
import { ContainerHeader } from './ContainerHeader';
import { paneModelsOf } from './paneModels';
import { EnvironmentSection, type EnvFlash } from './sections/EnvironmentSection';
import { LifecycleSection } from './sections/LifecycleSection';
import { MountsSection } from './sections/MountsSection';
import { PortsSection } from './sections/PortsSection';
import { ResourcesSection } from './sections/ResourcesSection';
import { RuntimeSection } from './sections/RuntimeSection';
import { SecuritySection } from './sections/SecuritySection';
import styles from './tab.module.css';

// What the panel says of one container of a Pod, or of its template: the header (what it is, the state it is in, what it runs and the buttons that act on it) and the sections that have something to say, in order: its resources
// as bars, how it runs, its ports, its lifecycle as timelines, its environment, its mounts and how it is secured. A section the spec says nothing for is not there. The filter of the environment is the panel's, because a reference to a variable in the
// command line sets it. The models are made once for the subject, the container and the objects (`paneModelsOf`), and not for each render: a key typed in the search draws the panel again.

export type ContainerPaneProps = {
  readonly subject: PodSpecSubject;
  readonly kind: ContainerKind;
  /** The container's name in the spec. */
  readonly name: string;
  readonly objects: ReferencedObjects;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** What the buttons press. A template runs nothing, so it has none whatever it is given. */
  readonly actions?: PodPaneActions | undefined;
  /** What reads the value of a Secret's key when Reveal is pressed on a variable that reads it. Absent: those rows are the mask and the size. */
  readonly readSecret?: ReadSecret | undefined;
};

const NO_FILTER: EnvFilter = { source: null, query: '' };

export function ContainerPane({ subject, kind, name, objects, resolve, actions, readSecret }: ContainerPaneProps) {
  const [filter, setFilter] = useState<EnvFilter>(NO_FILTER);
  const [flash, setFlash] = useState<EnvFlash | undefined>(undefined);
  // A reference to a variable, wherever it stands (the command line, a value), shows that variable alone and marks its row.
  const onVariable = useCallback((variable: string) => {
    setFilter({ source: null, query: variable, name: variable });
    setFlash((current) => ({ name: variable, serial: (current?.serial ?? 0) + 1 }));
  }, []);
  const models = useMemo(() => paneModelsOf(subject, kind, name, objects), [subject, kind, name, objects]);
  if (models === undefined) {
    return null;
  }

  const { listed, namespace, environment } = models;
  const { spec: container, status, state } = listed;
  const live = subject.mode === 'pod' ? actions : undefined;
  // What a section is wide for is said here, and the grid does the rest at any width of the panel: the resources and how it runs are one cell (a grid in a cell) that shares a row with
  // the ports where the panel has the room, so that the space under the bars is not empty beside a long list of ports, and each timeline, table, tree and checklist has a row of its own.
  // The resources and how it runs stand one over the other beside the ports, and side by side where there are none.
  const resources = <ResourcesSection model={models.resources} scales={models.scales} qos={models.qos} />;
  const runtime = <RuntimeSection model={models.runtime} />;
  const sections: readonly SectionGridSection[] = [
    ...(models.ports.length === 0 ? [
      { id: 'resources', content: resources },
      { id: 'runtime', content: runtime },
    ] : [
      { id: 'compute', content: models.resources.length === 0 && models.runtime.length === 0 ? null : <SectionGrid sections={[{ id: 'resources', content: resources, span: 'full' }, { id: 'runtime', content: runtime, span: 'full' }]} /> },
      { id: 'ports', content: <PortsSection model={models.ports} forward={live === undefined ? undefined : (port) => live.forward(name, port)} /> },
    ]),
    { id: 'lifecycle', content: <LifecycleSection model={models.lifecycle} waitingSince={models.waitingSince} />, span: 'full' },
    { id: 'environment', content: <EnvironmentSection model={environment} resolve={resolve} namespace={namespace} container={name} filter={filter} onFilter={setFilter} onVariable={onVariable} flash={flash} readSecret={readSecret} />, span: 'full' },
    { id: 'mounts', content: <MountsSection model={models.mounts} resolve={resolve} namespace={namespace} container={name} readSecret={readSecret} />, span: 'full' },
    { id: 'security', content: <SecuritySection model={models.security} containers={models.containers} entry={models.entry} level={3} />, span: 'full' },
  ];
  return (
    <div className={styles.pane}>
      <ContainerHeader
        kind={kind}
        container={container}
        status={status}
        state={state}
        visual={containerVisualKey(subject.addressKey, kind, name)}
        variables={models.variables}
        platform={models.platform}
        onVariable={onVariable}
        logs={live?.logs(name)}
        shell={kind === 'init' ? undefined : live?.shell(name)}
        debug={kind === 'regular' ? live?.debug(name) : undefined}
      />
      <SectionGrid sections={sections} />
    </div>
  );
}
