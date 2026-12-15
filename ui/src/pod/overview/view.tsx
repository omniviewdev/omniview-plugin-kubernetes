import { CellView, type DataTableColumn, type KeyValueRow, type LinkTarget, type PageHeaderCommand, type PageHeaderFact, type PageHeaderState, type TagItem } from '@omniviewdev/kit';
import type { DetailSection, DetailTableSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';

import type { PodPlacement } from '../../extensions/pod';
import type { ObjectRef } from '../../kinds/detail/overview';
import { stateCell } from '../../kinds/display';
import { Run } from '../../podspec/cells';
import { podSpecSections } from '../../podspec/sections';
import type { ContainersTabView } from '../../podspec/tab/view';
import type { PodForwardCommand } from '../forward/command';
import type { PodLogsCommand } from '../logs/command';
import type { PodShellCommand } from '../terminal/command';

import { Since } from './cells';
import type { ConditionRow, PodOverview, TagModel } from './model';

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

// --- tables -----------------------------------------------------------------------------------------------------------------------------------------------------------

const CONDITION_COLUMNS: ReadonlyArray<DataTableColumn<ConditionRow>> = [
  {
    id: 'type',
    header: 'Condition',
    fit: 'id',
    text: (row) => row.type,
    cell: (row) => <CellView cell={stateCell({ word: row.type, role: row.role, tip: row.message }, 'No condition')} />,
  },
  { id: 'status', header: 'Status', fit: 'fixed', width: 88, cell: (row) => row.status },
  { id: 'reason', header: 'Reason', fit: 'flex', text: (row) => row.reason ?? '', cell: (row) => <Run text={row.reason} name="No reason" tip={row.message ?? row.reason} /> },
  { id: 'changed', header: 'Last change', fit: 'fixed', width: 112, align: 'end', cell: (row) => <Since at={row.changedAt} /> },
];

// --- sections ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** A tag is its key and value; a protected annotation shows the mask where its value would be (its value is not in the data), so the key says it exists and the value is never in the page. */
function tagsOf(models: readonly TagModel[]): readonly TagItem[] {
  return models.map((model) => ({ key: model.key, value: model.protected ? MASK : model.value }));
}

/**
 * The sections of the Overview that have something to say, in the order the design gives them (K59: the Details card, the containers, the volumes, the conditions; the aside after). The containers and the volumes are the tables of the
 * Pod's template, drawn as the template of every workload is (`../../podspec/sections.tsx`), with what the platform says of each container.
 */
function sectionsOf(overview: PodOverview, resolve: PodViewInputs['resolve']): readonly DetailSection[] {
  const details: readonly KeyValueRow[] = overview.details.map((row) => ({ id: row.id, label: row.label, value: row.text, mono: row.mono }));
  const sections: ReadonlyArray<DetailSection | undefined> = [
    details.length === 0 ? undefined : { id: 'details', kind: 'kv', title: 'Details', priority: 10, columns: 2, rows: details },
    ...podSpecSections(overview, { resolve, status: true }),
    overview.conditions.length === 0
      ? undefined
      : ({ id: 'conditions', kind: 'table', title: 'Conditions', priority: 90, columns: CONDITION_COLUMNS, rows: overview.conditions, getRowKey: (row) => row.key } satisfies DetailTableSection<ConditionRow>),
    overview.labels.length === 0
      ? undefined
      : { id: 'labels', kind: 'tags', title: 'Labels', count: overview.labels.length, placement: 'aside', priority: 30, visible: 10, items: tagsOf(overview.labels) },
    overview.annotations.length === 0
      ? undefined
      : { id: 'annotations', kind: 'tags', title: 'Annotations', count: overview.annotations.length, placement: 'aside', priority: 40, visible: 6, items: tagsOf(overview.annotations) },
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
  /** The Pod's shell button, any explicit container choices and a possible native launch failure. */
  readonly shell: PodShellCommand;
  /** The host's confirmed Delete control, if available. */
  readonly remove?: PageHeaderCommand | undefined;
  readonly deleteOperation?: DetailView['operation'];
  readonly visual?: DetailView['visual'];
  /** Where a reference to another object goes (the Secret a volume reads, say), or undefined when the plugin has no page for its kind: the plugin's one answer, which the generic page of every kind asks too (`../../kinds`). */
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  /** What the page places for the located, current Pod (`../../extensions/pod.ts`): its scope key, the points of its tab strip and header menu and the outlets of its Overview. Absent where the page places nothing. */
  readonly placement?: PodPlacement;
  /** The Containers tab: the content the host draws as given, and the number of containers on the tab. */
  readonly containers?: ContainersTabView | undefined;
  readonly secondaryTabs?: DetailView['tabs'];
};

/** The page's view of the Pod: what the host draws while the object is there. A function of the Pod's overview, of the age the clock gives it and of the Logs and Forward port commands the page gives the header. */
export function podView(
  overview: PodOverview,
  { age, logs, forward, shell, remove, deleteOperation, placement, visual, resolve, containers, secondaryTabs }: PodViewInputs,
): DetailView {
  const operation = forward.operation ?? shell.operation ?? deleteOperation;
  return {
    state: stateOf(overview.header.state),
    ...(visual === undefined ? {} : { visual }),
    facts: factsOf(overview.header, age),
    commands: {
      primary: { id: 'logs', label: 'Logs', onSelect: logs.onSelect, disabledReason: logs.disabledReason, menu: logs.menu },
      secondary: [shell.button],
      danger: remove,
      menu: forward.entries.length === 0 ? undefined : forward.entries,
    },
    ...(operation === undefined ? {} : { operation }),
    ...placement?.view,
    ...(containers?.count === undefined ? {} : { counts: { containers: containers.count } }),
    tabs: {
      overview: {
        kind: 'overview',
        sections: sectionsOf(overview, resolve),
        ...(placement === undefined || placement.overview.length === 0
          ? {}
          : { outlets: placement.overview }),
      },
      ...(containers === undefined ? {} : { containers: { kind: 'custom', content: containers.content } }),
      ...secondaryTabs,
    },
  };
}
