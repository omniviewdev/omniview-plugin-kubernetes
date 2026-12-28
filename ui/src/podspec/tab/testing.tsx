import { LinkProvider, MenuHost, VisualSourceProvider, type VisualSource } from '@omniviewdev/kit';
import { expectNoProse } from '@omniviewdev/runtime/ui/testing';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { vi, type Mock } from 'vitest';

import { detailTarget } from '../../kinds';
import { templateReader } from '../../kinds/detail/template';
import { toPodDetail } from '../../pod/data/object';
import type { ReferencedObjects } from '../env';
import { labConfigMapData, labController, labPod, labSecretSizes, recordOf, type LabController, type LabPod } from '../testing';
import { useReferencedObjects } from '../useReferencedObjects';

import type { PaneAction, PodPaneActions } from './actions';
import { ContainersTab, type ContainersTabProps } from './ContainersTab';
import { action, handler, layOutTables, matrixCell, matrixOf, pass, podOf as podDetailOf } from './sections/testing';

// Test support only: nothing in the pages imports this file. The Containers tab as a person meets it: a Pod or a template of the lab, drawn through the kit's own parts, with the objects its environment reads answered by the test (the read is its own
// seam, `../useReferencedObjects.test.tsx`).

export { action, handler, layOutTables, matrixCell, matrixOf, pass };

export const podSubject = (name: LabPod, addressKey: string | undefined = 'address:lab'): ContainersTabProps['subject'] => ({ mode: 'pod', pod: toPodDetail(labPod(name)), addressKey });

export const templateSubject = (kind: LabController = 'Deployment'): ContainersTabProps['subject'] => templateReader(kind === 'CronJob' ? 'jobTemplate' : 'spec')(recordOf(kind, labController(kind)));

/** A spec as a Pod of its own: what a test says of one thing, and nothing else. */
export const podOf = (spec: Record<string, unknown>, status: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}): ContainersTabProps['subject'] => ({
  mode: 'pod',
  pod: podDetailOf(spec, status, metadata),
  addressKey: undefined,
});

/** A spec as the template of a workload: its labels and annotations, the key of its visual in the window's store once the page has read it, and the selector its controller finds the Pods by. */
export const templateOf = (
  spec: Record<string, unknown>,
  labels: Record<string, string> = {},
  annotations: Record<string, string> = {},
  addressKey: string | undefined = undefined,
  selector: Extract<ContainersTabProps['subject'], { readonly mode: 'template' }>['selector'] = undefined,
): ContainersTabProps['subject'] => ({
  mode: 'template',
  spec: toPodDetail({ spec }).spec,
  labels,
  annotations,
  namespace: 'cv1',
  addressKey,
  selector,
});

/** The ConfigMaps and the Secrets of the lab as the plugin's backend sends them, every one read. */
export const LAB_OBJECTS: ReferencedObjects = {
  configMaps: { state: 'ready', objects: new Map(['app-config', 'app-settings', 'flags', 'kube-root-ca.crt'].map((name) => [name, labConfigMapData(name)] as const)) },
  secrets: { state: 'ready', objects: new Map(['api-tls', 'app-db'].map((name) => [name, labSecretSizes(name)] as const)) },
};

/** What the read of the objects answers: the test says it, and the tab draws it. */
export const answerObjects = (objects: ReferencedObjects = LAB_OBJECTS): void => {
  vi.mocked(useReferencedObjects).mockReturnValue(objects);
};

let serial = 0;

/** Each tab is of a page of its own, so that the entry one test chose is not the entry another opens on. */
export const pageOf = (subject: ContainersTabProps['subject']): ContainersTabProps['page'] => {
  serial += 1;
  return { plugin: 'kubernetes', connection: 'kind-a', kind: subject.mode === 'pod' ? 'Pod' : 'Deployment', namespace: 'cv1', name: `probe-${String(serial)}` };
};


/** The commands of a Pod's buttons as spies: what each answers when it is asked, and the calls it was asked in. */
export type SpiedActions = { readonly [Key in keyof PodPaneActions]: Mock<PodPaneActions[Key]> };

/** The commands of a Pod's buttons, each a spy: Logs everywhere, Shell in the containers, Forward for every port, unless the test says other answers. A spy answers the same action each time it is asked the same thing, as the page's own commands do. */
export function actionsOf(over: Partial<PodPaneActions> = {}): SpiedActions {
  const made = new Map<string, PaneAction>();
  const stable = (key: string): PaneAction => {
    let found = made.get(key);
    if (found === undefined) {
      found = action();
      made.set(key, found);
    }

    return found;
  };
  return {
    logs: vi.fn<PodPaneActions['logs']>(over.logs ?? ((container) => stable(`logs:${container}`))),
    shell: vi.fn<PodPaneActions['shell']>(over.shell ?? ((container) => stable(`shell:${container}`))),
    debug: vi.fn<PodPaneActions['debug']>(over.debug ?? ((container) => stable(`debug:${container}`))),
    forward: vi.fn<PodPaneActions['forward']>(over.forward ?? ((container, port) => stable(`forward:${container}:${String(port)}`))),
  };
}

/** The tab drawn as the window draws it: with the visuals its store holds, when a test says it holds some (without a source a glyph draws what it falls back to). */
export function renderTab(subject: ContainersTabProps['subject'], over: Partial<ContainersTabProps> & { readonly visuals?: VisualSource } = {}) {
  const { visuals, ...given } = over;
  const props: ContainersTabProps = { subject, resolve: detailTarget, page: pageOf(subject), ...given };
  const tree = (current: ContainersTabProps) => {
    const tab = (
      <LinkProvider handler={handler}>
        <MenuHost>
          <ContainersTab {...current} />
        </MenuHost>
      </LinkProvider>
    );
    return visuals === undefined ? tab : <VisualSourceProvider source={visuals}>{tab}</VisualSourceProvider>;
  };
  const view = render(tree(props));
  return { ...view, props, update: (next: Partial<ContainersTabProps>) => { view.rerender(tree({ ...props, ...next })); } };
}

/** Chooses an entry of the list, by the name the entry has for a screen reader. */
export const choose = (name: RegExp | string): void => {
  fireEvent.click(screen.getByRole('tab', { name }));
};

/** The section of the pane that has this title. */
export function section(title: string): HTMLElement {
  const found = screen.getByRole('heading', { name: title }).closest<HTMLElement>('[data-ov-part="section-card"]');
  if (found === null) {
    throw new TypeError(`${title} is not a section`);
  }

  return found;
}

/** The titles of the sections of the panel, in order: the headings of the cards, and not the names a matrix draws for its columns, which are headings of the kit's too. */
export const sectionTitles = (): readonly string[] => [...screen.getByRole('tabpanel').querySelectorAll('[data-ov-part="section-card"] :is(h2, h3)[data-ov-part="heading"]')].map((heading) => heading.textContent ?? '');

export { within };

/** What a part of the kit draws that is data and not words of the page: the handler a probe runs is a command line. */
const KIT_DATA = ['[data-ov-part="meta"]'] as const;

/** Fails on a sentence on the surface: the text of the page is names, values and numbers, and what the plugin or the kit draws that is the cluster's own words is data. */
export const noProse = (root: Element): void => {
  expectNoProse(root, { ignore: KIT_DATA });
};
