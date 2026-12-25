import type { PageHeaderCommand, PageHeaderFact, PageHeaderState, TagItem } from '@omniviewdev/kit';
import type { DetailKvRow, DetailSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import { createElement, Fragment } from 'react';

import type { PodPlacement } from '../../extensions/pod';
import type { Resolve } from '../../kinds/definition';
import { conditionsSection } from '../../kinds/detail/conditionsSection';
import { paired } from '../../kinds/detail/overview';
import { podSpecSections } from '../../podspec/sections';
import type { ContainersTabView } from '../../podspec/tab/view';
import type { DebugContainerCommand } from '../debug/useDebugContainer';
import type { PodForwardCommand } from '../forward/command';
import type { PodLogsCommand } from '../logs/command';
import type { PodShellCommand } from '../terminal/command';

import type { PodOverview, TagModel } from './model';

// A Pod's Overview as the host draws it: the header's state, facts and commands, the counts, and the Overview tab's sections (the contribution contract's
// `DetailView`). What the page says is `model.ts`'s; this file decides how it is drawn, from the kit's atoms. It imports the kit, the model and the tables of a template, which a workload's page draws too (`../../podspec/`).

/** What a protected annotation shows in place of its value: the mock's mask. The value itself is never in the data. */
export const MASK = '••••••••';

// --- the header -------------------------------------------------------------------------------------------------------------------------------------------------------

/** The state chip. A word the table has no role for gets the neutral `info` role: a chip needs one, and the word keeps its spelling. Work that waits to start is drawn with the clock. */
function stateOf(state: PodOverview['header']['state']): PageHeaderState | undefined {
  if (state === undefined) {
    return undefined;
  }

  const role = state.role ?? 'info';
  return role === 'progress' ? { role, label: state.word, queued: state.word === 'Pending' } : { role, label: state.word };
}

function factsOf({ namespace, node }: PodOverview['header'], age: string): readonly PageHeaderFact[] {
  return [namespace, node ?? '', age].filter((text) => text !== '').map((text) => ({ text }));
}

// --- sections ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** A tag is its key and value; a protected annotation shows the mask where its value would be (its value is not in the data), so the key says it exists and the value is never in the page. */
function tagsOf(models: readonly TagModel[]): readonly TagItem[] {
  return models.map((model) => ({ key: model.key, value: model.protected ? MASK : model.value }));
}

/**
 * The facts of the Pod and its conditions share the first row, so that its readiness is read without a scroll; the tables follow, and the labels and annotations share the last. The containers and the volumes are the tables of the
 * Pod's template, drawn as the template of every workload is (`../../podspec/sections.tsx`), with what the platform says of each container.
 */
function sectionsOf(overview: PodOverview, { resolve, release, usage = [], problem }: Pick<PodViewInputs, 'resolve' | 'release' | 'usage' | 'problem'>): readonly DetailSection[] {
  const own: readonly DetailKvRow[] = overview.details.map((row) => ({ id: row.id, label: row.label, cell: { kind: 'text', text: row.text, ...(row.mono === true ? { mono: true } : {}) },
    // A name of another object has a line of its own.
    ...(row.id === 'node' || row.id === 'controller' ? { wide: true } : {}) }));
  const details = release === undefined ? own : [...own, release];
  const sections: ReadonlyArray<DetailSection | undefined> = [
    problem,
    details.length === 0 ? undefined : { id: 'details', kind: 'kv', title: 'Details', priority: 10, columns: 2, labelWidth: 96, rows: paired(details) },
    conditionsSection(overview.conditions, 11),
    ...usage,
    ...podSpecSections(overview, { resolve, status: true }),
    overview.labels.length === 0
      ? undefined
      : { id: 'labels', kind: 'tags', title: 'Labels', count: overview.labels.length, priority: 91, visible: 10, items: tagsOf(overview.labels) },
    overview.annotations.length === 0
      ? undefined
      : { id: 'annotations', kind: 'tags', title: 'Annotations', count: overview.annotations.length, priority: 92, visible: 6, items: tagsOf(overview.annotations) },
  ];
  return sections.filter((section): section is DetailSection => section !== undefined);
}

export type PodViewInputs = {
  /** The Pod's age, as the clock keeps it ("8m"): the page's hook reads it, so the header stays current. Empty when the Pod has no creation time. */
  readonly age: string;
  /** The Logs command: the page's own (`../logs/command.ts`), which opens a session in the host's Logs tool, or says why it cannot. */
  readonly logs: PodLogsCommand;
  /** The entries that forward a port of the Pod and the operation the forward is at: the page's own (`../forward/command.ts`), which asks the host to start the forward, or gives no entry. */
  readonly forward: PodForwardCommand;
  /** Debug a container: the header's button, its form and why an addition failed (`../debug`). */
  readonly debug?: DebugContainerCommand;
  /** The Pod's shell button, any explicit container choices and a possible native launch failure. */
  readonly shell: PodShellCommand;
  /** The host's confirmed Delete control, if available. */
  readonly remove?: PageHeaderCommand | undefined;
  readonly objectOperation?: DetailView['operation'];
  readonly visual?: DetailView['visual'];
  /** Where a reference to another object goes (the Secret a volume reads, say), or undefined when the plugin has no page for its kind: the plugin's one answer, which the generic page of every kind asks too (`../../kinds`). */
  readonly resolve: Resolve;
  /** The row that says which Helm release the Pod belongs to (`../../related/release.ts`). It is read after the Pod, from other objects, so it is not in the overview of the record. */
  readonly release?: DetailKvRow | undefined;
  /** What the page places for the located, current Pod (`../../extensions/pod.ts`): its scope key, the points of its tab strip and header menu and the outlets of its Overview. Absent where the page places nothing. */
  readonly placement?: PodPlacement;
  /** The Containers tab: the content the host draws as given, and the number of containers on the tab. */
  readonly containers?: ContainersTabView | undefined;
  readonly secondaryTabs?: DetailView['tabs'];
  /** What is wrong with the Pod, said first (`./problems.ts`). */
  readonly problem?: DetailSection | undefined;
  /** What the Pod uses now and over the last hour (`../../metrics/usage.ts`). */
  readonly usage?: readonly DetailSection[] | undefined;
};

/** The page's view of the Pod: what the host draws while the object is there. A function of the Pod's overview, of the age the clock gives it and of the Logs and Forward port commands the page gives the header. */
export function podView(
  overview: PodOverview,
  { age, logs, forward, shell, debug, remove, objectOperation, placement, visual, resolve, release, containers, secondaryTabs, usage, problem }: PodViewInputs,
): DetailView {
  const operation = forward.operation ?? debug?.operation ?? shell.operation ?? objectOperation;
  // The sheets and dialogs of the page: the host mounts them once, in the top layer, whichever tab is shown.
  const layer = forward.dialog === undefined && debug?.dialog === undefined ? undefined : createElement(Fragment, null, forward.dialog, debug?.dialog);
  return {
    state: stateOf(overview.header.state),
    ...(visual === undefined ? {} : { visual }),
    facts: factsOf(overview.header, age),
    commands: {
      primary: { id: 'logs', label: 'Logs', onSelect: logs.onSelect, disabledReason: logs.disabledReason, menu: logs.menu },
      secondary: debug === undefined ? [shell.button] : [shell.button, debug.button],
      danger: remove,
      menu: forward.entries.length === 0 ? undefined : forward.entries,
    },
    ...(operation === undefined ? {} : { operation }),
    ...(layer === undefined ? {} : { layer }),
    ...placement?.view,
    ...(containers?.count === undefined ? {} : { counts: { containers: containers.count } }),
    tabs: {
      overview: {
        kind: 'overview',
        sections: sectionsOf(overview, { resolve, release, usage, problem }),
        ...(placement === undefined || placement.overview.length === 0
          ? {}
          : { outlets: placement.overview }),
      },
      ...(containers === undefined ? {} : { containers: { kind: 'custom', content: containers.content } }),
      ...secondaryTabs,
    },
  };
}
