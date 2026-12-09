import type { LinkTarget } from '@omniviewdev/kit';

import type { ObjectRef } from '../../kinds/detail/overview';
import { podFacts, templateTags } from '../facts';
import { portsOf } from '../ports';
import { budgetOf, qosOfSubject } from '../resources';
import { placementOf } from '../scheduling';
import { podSecurity } from '../security';
import { containerCountOf, specOf, type PodSpecSubject } from '../subject';

import type { PodPaneActions } from './actions';
import { BudgetSection } from './sections/BudgetSection';
import { DetailsSection } from './sections/DetailsSection';
import { NetworkSection, type PodPort } from './sections/NetworkSection';
import { PlacementSection } from './sections/PlacementSection';
import { PodSecuritySection } from './sections/SecuritySection';
import { StartupSection } from './sections/StartupSection';
import { TagsSection } from './sections/TagsSection';
import styles from './tab.module.css';

// What the panel says of the Pod as a whole, or for a workload of its template: the budget of its resources, where it may run, how it is reached, how it is secured and its other settings, and for a template the labels and annotations its Pods are
// made with. Each section is a picture of one thing the spec says, and none is there for a spec that says nothing of it. A Pod and a template have the same sections: the subject decides what is in them.

export type PodPaneProps = {
  readonly subject: PodSpecSubject;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** What the buttons press. A template runs nothing, so it has none whatever it is given. */
  readonly actions?: PodPaneActions | undefined;
  /** Chooses an entry of the list: the container a chip of the Pod's security names. */
  readonly onSelect: (entry: string) => void;
};

export function PodPane({ subject, resolve, actions, onSelect }: PodPaneProps) {
  const spec = specOf(subject);
  const pod = subject.mode === 'pod' ? subject.pod : undefined;
  const live = subject.mode === 'pod' ? actions : undefined;
  const facts = podFacts(subject);
  const tags = templateTags(subject);
  // The ports of every container, init containers and debug containers too, each with its container.
  const ports: readonly PodPort[] = [spec.initContainers, spec.containers, spec.ephemeralContainers].flatMap((containers) =>
    (containers ?? []).flatMap((container) => portsOf(container, spec).map((port) => ({ container: container.name, port }))),
  );
  return (
    <div className={styles.pane}>
      <BudgetSection model={budgetOf(spec)} qos={qosOfSubject(subject)} />
      <PlacementSection model={placementOf(spec, pod)} resolve={resolve} />
      <NetworkSection facts={facts} ports={ports} forward={live === undefined ? undefined : (container, port) => live.forward(container, port)} />
      {(containerCountOf(spec) ?? 0) === 0 ? null : <PodSecuritySection model={podSecurity(spec)} onSelect={onSelect} />}
      {pod === undefined ? null : <StartupSection pod={pod} />}
      <DetailsSection facts={facts} resolve={resolve} />
      <TagsSection title="Labels" tags={tags.labels} />
      <TagsSection title="Annotations" tags={tags.annotations} />
    </div>
  );
}
