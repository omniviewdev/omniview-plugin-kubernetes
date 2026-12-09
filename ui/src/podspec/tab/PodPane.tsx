import { SectionGrid, type LinkTarget, type SectionGridSection } from '@omniviewdev/kit';

import type { ObjectRef } from '../../kinds/detail/overview';
import { configurationOf } from '../configuration';
import { podFacts, templateTags } from '../facts';
import { portsOf } from '../ports';
import { budgetOf, qosOfSubject } from '../resources';
import { placementOf } from '../scheduling';
import { podSecurity } from '../security';
import { containerCountOf, namespaceOf, specOf, type PodSpecSubject } from '../subject';
import { volumeUseOf } from '../volumeUse';

import type { PodPaneActions } from './actions';
import { containerHeaders } from './containerHeaders';
import { BudgetSection } from './sections/BudgetSection';
import { ConfigurationSection } from './sections/ConfigurationSection';
import { DetailsSection } from './sections/DetailsSection';
import { NetworkSection, type PodPort } from './sections/NetworkSection';
import { PlacementSection } from './sections/PlacementSection';
import { SecuritySection } from './sections/SecuritySection';
import { SelectorSection } from './sections/SelectorSection';
import { StartupSection } from './sections/StartupSection';
import { TagsSection } from './sections/TagsSection';
import { VolumesSection } from './sections/VolumesSection';
import styles from './tab.module.css';

// What the panel says of the Pod as a whole, or for a workload of its template: the budget of its resources, where it may run, how it is reached, what its containers read and mount, how it is secured, how it started and its other settings, and for a
// template the selector its controller finds its Pods by and the labels and annotations its Pods are made with. Each section is a picture of one thing the spec says, and none is there for a spec that says nothing of it. A Pod and a template have the same sections: the subject decides what is in them.

export type PodPaneProps = {
  readonly subject: PodSpecSubject;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** What the buttons press. A template runs nothing, so it has none whatever it is given. */
  readonly actions?: PodPaneActions | undefined;
};

export function PodPane({ subject, resolve, actions }: PodPaneProps) {
  const spec = specOf(subject);
  const pod = subject.mode === 'pod' ? subject.pod : undefined;
  const live = subject.mode === 'pod' ? actions : undefined;
  const facts = podFacts(subject);
  const tags = templateTags(subject);
  const namespace = namespaceOf(subject);
  const volumes = volumeUseOf(spec, namespace);
  // The names of the containers, which the matrices of the Pod share for their rows and their columns.
  const headers = containerHeaders(subject);
  // The ports of every container, init containers and debug containers too, each with its container.
  const ports: readonly PodPort[] = [spec.initContainers, spec.containers, spec.ephemeralContainers].flatMap((containers) =>
    (containers ?? []).flatMap((container) => portsOf(container, spec).map((port) => ({ container: container.name, port }))),
  );
  // What a section is wide for is said here: the small ones (the budget, where the Pod may run, its settings and its selector) share a row where the panel has the room, the network and the configuration are a pair of their own that shares a row of the panel
  // (a grid in a row, so that the budget's row does not take them in), and each matrix, each timeline and each list of tags (a key and a value that run long) has a row of its own.
  const sections: readonly SectionGridSection[] = [
    { id: 'budget', content: <BudgetSection model={budgetOf(spec)} qos={qosOfSubject(subject)} /> },
    { id: 'placement', content: <PlacementSection model={placementOf(spec, pod)} resolve={resolve} /> },
    {
      id: 'wiring',
      content: (
        <SectionGrid
          sections={[
            { id: 'network', content: <NetworkSection facts={facts} ports={ports} forward={live === undefined ? undefined : (container, port) => live.forward(container, port)} /> },
            { id: 'configuration', content: <ConfigurationSection model={configurationOf(spec, namespace)} containers={headers} resolve={resolve} /> },
          ]}
        />
      ),
      span: 'full',
    },
    { id: 'volumes', content: volumes === undefined ? null : <VolumesSection model={volumes} containers={headers} />, span: 'full' },
    { id: 'security', content: (containerCountOf(spec) ?? 0) === 0 ? null : <SecuritySection model={podSecurity(spec)} containers={headers} />, span: 'full' },
    { id: 'startup', content: pod === undefined ? null : <StartupSection pod={pod} />, span: 'full' },
    { id: 'details', content: <DetailsSection facts={facts} resolve={resolve} /> },
    { id: 'selector', content: subject.mode === 'template' ? <SelectorSection selector={subject.selector} /> : null },
    { id: 'labels', content: <TagsSection title="Labels" tags={tags.labels} />, span: 'full' },
    { id: 'annotations', content: <TagsSection title="Annotations" tags={tags.annotations} />, span: 'full' },
  ];
  return (
    <div className={styles.pane}>
      <SectionGrid sections={sections} />
    </div>
  );
}
