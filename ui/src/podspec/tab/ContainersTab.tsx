import { NavList, TabPanel, type LinkTarget } from '@omniviewdev/kit';
import { useEffect, useId, useMemo } from 'react';

import type { ObjectRef } from '../../kinds/detail/overview';
import { ObjectVisualProvider } from '../ObjectVisualProvider';
import { objectReferences } from '../references';
import { secretReader } from '../reveal';
import { namespaceOf, specOf, type PodSpecSubject } from '../subject';
import { resolveSelection, switcherOf } from '../switcher';
import { useReferencedObjects } from '../useReferencedObjects';

import type { PodPaneActions } from './actions';
import { ContainerPane } from './ContainerPane';
import { PodPane } from './PodPane';
import { selectionKey, useSelection, type SelectionPage } from './selection';
import styles from './tab.module.css';

// The Containers tab: a list of the Pod (or the template of a workload) and its containers beside the one panel that the list switches. The list is the kit's `NavList` and the panel its `TabPanel`: one tablist, one panel, named by the entry that
// is chosen. The entry is kept for each page by the plugin (`selection.ts`), and the tab opens on the first container that is failing, and on the first container otherwise. The ConfigMaps and the Secrets the containers name are read here, once for
// the whole tab, and only while it is shown: the host mounts the content of a tab only while the tab is the one on screen.

export type ContainersTabProps = {
  readonly subject: PodSpecSubject;
  /** Where a reference to another object goes, or undefined when the plugin has no page for its kind. */
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** The page the tab is of: it keeps the entry that was chosen, and says which connection the objects the containers name are read from. */
  readonly page: SelectionPage;
  /** What the buttons of a Pod press (the page's own commands, asked for one container or one port). Absent for a template, which runs nothing. */
  readonly actions?: PodPaneActions | undefined;
};

export function ContainersTab({ subject, resolve, page, actions }: ContainersTabProps) {
  const id = useId();
  const switcher = switcherOf(subject);
  const [chosen, choose] = useSelection(selectionKey(page));
  const selected = resolveSelection(switcher, chosen);
  // The entry the tab opens on is the person's place from then on: a change of the states of the containers (one that crash-loops is running between two crashes) does not give the pane to another one, and a container that is gone gives way once.
  useEffect(() => {
    if (chosen !== selected) {
      choose(selected);
    }
  }, [chosen, selected, choose]);
  const entry = switcher.entries.find((candidate) => candidate.id === selected);
  const objects = useReferencedObjects({ pluginID: page.plugin, connectionID: page.connection, namespace: namespaceOf(subject), names: objectReferences(specOf(subject)) });
  // What a press of Reveal asks, for the plugin the page is of: the host's one-shot call, which keeps nothing of the answer.
  const readSecret = useMemo(() => secretReader(page.plugin), [page.plugin]);
  return (
    <div className={styles.tab}>
      <div className={styles.layout}>
        <div className={styles.list}>
          <NavList id={id} label="Container list" groups={switcher.groups} selected={selected} onSelect={choose} />
        </div>
        <div className={styles.panel}>
          <ObjectVisualProvider objects={objects}>
            <TabPanel id={id} selected={selected}>
              {entry === undefined ? null : entry.kind === 'pod' ? (
                <PodPane key={entry.id} subject={subject} resolve={resolve} actions={actions} />
              ) : (
                <ContainerPane key={entry.id} subject={subject} kind={entry.kind} name={entry.name} objects={objects} resolve={resolve} actions={actions} readSecret={readSecret} />
              )}
            </TabPanel>
          </ObjectVisualProvider>
        </div>
      </div>
    </div>
  );
}
