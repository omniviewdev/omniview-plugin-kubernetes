import { ErrorBody, LoadingBody, type PageHeaderFact, type PageHeaderState, type PageOperation, type TagItem } from '@omniviewdev/kit';
import type { DetailSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import type { ReactNode } from 'react';

import { podSpecSections } from '../../podspec/sections';
import type { ContainersTabView } from '../../podspec/tab/view';
import type { DetailTabContribution, KindSessions, Resolve } from '../definition';
import type { KindStatus } from '../status';

import { conditionsSection } from './conditionsSection';
import { MASK, type TagModel } from './metadata';
import { paired, type KindOverview } from './overview';
import type { KindObjectView } from './useKindObject';

// The page of an object as the host draws it (the contribution contract's `DetailView`), from a kind's overview: the header's state, facts and commands, and the Overview tab's sections.
// What the page says is the kind's (`overview.ts`), as data: the rows of its sections are cells, which the host checks and draws. This file lays the sections out, for every kind alike. It imports the kit and the kinds' own types only.

// --- the header -------------------------------------------------------------------------------------------------------------------------------------------------------

/** The state chip. A word the table has no role for gets the neutral `info` role: a chip needs one, and the word keeps its spelling. Work that waits to start is drawn with the clock. */
function stateOf(state: KindStatus | undefined): PageHeaderState | undefined {
  if (state === undefined) {
    return undefined;
  }

  const role = state.role ?? 'info';
  return role === 'progress' ? { role, label: state.word, queued: state.word === 'Pending' } : { role, label: state.word };
}

/** The mock's identity line (K59): at most three of Kind, Namespace and Age, after the state. An object that lives in no namespace says none; one with no creation time says no age. */
function factsOf(kind: string, namespace: string | undefined, age: string): readonly PageHeaderFact[] {
  return [kind, namespace ?? '', age].filter((text) => text !== '').map((text) => ({ text }));
}

// --- sections ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** A tag is its key and value; a protected annotation shows the mask where its value would be (its value is not in the data), so the key says it exists and the value is never in the page. */
function tagsOf(models: readonly TagModel[]): readonly TagItem[] {
  return models.map((model) => ({ key: model.key, value: model.protected ? MASK : model.value }));
}

export type DetailViewInputs = Pick<KindSessions, 'operation'> & {
  /** The Kind as the API spells it (`Deployment`): the first fact of the identity line. */
  readonly kind: string;
  /** The object's namespace, from its route; undefined for a kind that lives in no namespace. */
  readonly namespace: string | undefined;
  /** The object's age, as the clock keeps it (`6d`): the page's hook reads it, so the header stays current. Empty when the object has no creation time. */
  readonly age: string;
  readonly commands?: DetailView['commands'];
  /** Where a reference to another object goes, or undefined when the plugin has no page for its kind: for the tables of the Pod template, whose chips link to what a volume names. */
  readonly resolve: Resolve;
  readonly visual?: DetailView['visual'];
  /** The Containers tab, for a kind that makes Pods: the content the host draws as given, and the number of containers on the tab. Absent for any other kind. */
  readonly containers?: ContainersTabView | undefined;
  readonly ownerTabs?: DetailView['tabs'] | undefined;
  readonly secondaryTabs?: DetailView['tabs'] | undefined;
  /** The sheets and dialogs of the page (the command's dialog, the viewer a card opens): the host mounts them once, in the top layer, whichever tab is shown. */
  readonly layer?: ReactNode;
};

/** The sections of the Overview that have something to say, in the order the design gives them (the Details and the Conditions share the first row, the kind's own sections and tables follow, and the labels and annotations share the last). */
function sectionsOf(overview: KindOverview, resolve: Resolve): readonly DetailSection[] {
  const sections: ReadonlyArray<DetailSection | undefined> = [
    overview.details.length === 0 ? undefined : { id: 'details', kind: 'kv', title: 'Details', priority: 10, columns: 2, rows: paired(overview.details) },
    conditionsSection(overview.conditions, 11),
    ...(overview.sections ?? []),
    ...(overview.template === undefined ? [] : podSpecSections(overview.template, { resolve, status: false })),
    overview.labels.length === 0
      ? undefined
      : { id: 'labels', kind: 'tags', title: 'Labels', count: overview.labels.length, priority: 91, visible: 10, items: tagsOf(overview.labels) },
    overview.annotations.length === 0
      ? undefined
      : { id: 'annotations', kind: 'tags', title: 'Annotations', count: overview.annotations.length, priority: 92, visible: 6, items: tagsOf(overview.annotations) },
  ];
  return sections.filter((section): section is DetailSection => section !== undefined);
}

/**
 * The header's word, the same on every tab, for an object read by its name alone, which does not change on the page by itself (`KindObjectView.unfollowed`). The header draws the text alone, so it starts with the fact; the
 * reason is the slot's name. A read that failed has the slot to itself.
 */
export function unfollowedOperation({ unfollowed, refreshing, unread, failure }: KindObjectView, plural: string, namespace: string | undefined): PageOperation | undefined {
  if (!unfollowed || failure !== undefined) {
    return undefined;
  }

  const title = `Not followed: you may not list ${plural}${namespace === undefined ? '' : ` in namespace ${namespace}`}`;
  if (refreshing) {
    return { title, state: 'running', text: 'Refreshing…', progress: 'indeterminate' };
  }

  return { title, state: 'paused', text: unread ? 'Not read yet. Try again in a few seconds.' : 'Not followed. Refresh to read again.' };
}

/** Construct the selected tab's element, not its data. The host mounts it only when the tab is shown. */
export function objectTabContent(
  { tab, Body, fill }: DetailTabContribution,
  pluginID: string,
  { readableRecord: record, readableTarget: target, refreshing, failure }: KindObjectView,
  ready: boolean,
  unambiguous: boolean,
): DetailView['tabs'] {
  const content = ready && unambiguous && record && target
    ? <Body pluginID={pluginID} record={record} target={target} />
    : refreshing && unambiguous
      ? <LoadingBody label={tab.label} columns={3} />
      : <ErrorBody title={`${tab.label} unavailable`} message={!unambiguous ? 'Select a connection to open this view.' : failure ? undefined : 'Refresh the resource to read its current version.'} />;
  return { [tab.id]: { kind: 'custom', content, ...(fill && { fill }) } };
}

/** Draw the overview with the page's own session and Delete controls. The host adds any catalog actions. */
export function detailView(overview: KindOverview, { kind, namespace, age, commands, layer, operation, resolve, visual, containers, ownerTabs, secondaryTabs }: DetailViewInputs): DetailView {
  return {
    state: stateOf(overview.state),
    ...(visual === undefined ? {} : { visual }),
    facts: factsOf(kind, namespace, age),
    commands,
    operation,
    ...(layer === undefined ? {} : { layer }),
    ...(containers?.count === undefined ? {} : { counts: { containers: containers.count } }),
    tabs: {
      ...ownerTabs,
      overview: { kind: 'overview', sections: sectionsOf(overview, resolve) },
      ...(containers === undefined ? {} : { containers: { kind: 'custom', content: containers.content } }),
      ...secondaryTabs,
    },
  };
}
