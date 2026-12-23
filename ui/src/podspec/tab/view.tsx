import type { DetailTab } from '@omniviewdev/runtime/ui/pages/v1';
import type { ReactNode } from 'react';

import { containerCountOf, specOf } from '../subject';

import { ContainersTab, type ContainersTabProps } from './ContainersTab';

// The Containers tab as a page gives it to the host: the tab's place on the strip (declared with the definition, before any data is read, so that nothing moves when the object arrives), and its content with the number of containers it holds.

/** The tab on the strip of a Pod and of every workload that makes Pods, after the Overview and before the Editor. */
export const CONTAINERS_TAB = { id: 'containers', label: 'Containers' } as const satisfies DetailTab;

/** What a page gives the host for the tab: its content, drawn as given, and the number after its label. */
export type ContainersTabView = {
  readonly content: ReactNode;
  /** All the containers of the spec, of every kind; none when the spec holds no list of containers, which a zero would say wrongly. */
  readonly count: number | undefined;
};

/** The element holds nothing until the host shows the tab: the models and the reads of the tab are made when it mounts, so a page whose tab is not shown has done none of them. */
export function containersTab(props: ContainersTabProps): ContainersTabView {
  return { content: <ContainersTab {...props} />, count: containerCountOf(specOf(props.subject)) };
}
