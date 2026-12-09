import type { NavListGroup, NavListItem } from '@omniviewdev/kit';

import { podStatusWord } from '../kinds/pods/status';
import { stateRole, type StateRole } from '../kinds/status';
import type { ContainerStatusDetail } from '../pod/data/object';
import { containersOf, containerStateOf } from '../pod/overview/model';

import { CONTAINER_KIND_TITLES, entryIdOf, type ContainerKind, type ContainerState } from './containers';
import type { ContainerSpec } from './object';
import { specOf, type PodSpecSubject } from './subject';
import { containerVisualKey, objectVisualKey } from './visual';

// The list that switches the Containers tab: the Pod, or for a workload its template, first; then the init containers, numbered and joined; then the containers; then the debug containers, each with a glyph of the state it is in. The tab opens on
// the first container that is failing, and on the first container otherwise. Pure and time-free.

/** The entry of the Pod, or of the template of a workload: what is said of the Pod as a whole. */
export const POD_ENTRY = 'pod';

export type SwitcherEntry = {
  readonly id: string;
  readonly kind: 'pod' | ContainerKind;
  /** The name the spec gives a container; `Pod` or `Template` for the first entry. */
  readonly name: string;
};

export type Switcher = {
  /** The groups the list draws. */
  readonly groups: readonly NavListGroup[];
  /** The entries in the order they are drawn. */
  readonly entries: readonly SwitcherEntry[];
  /** The entry the tab opens on. */
  readonly initial: string;
};

/** The kinds in the order the list draws them. */
const KINDS: readonly ContainerKind[] = ['init', 'regular', 'ephemeral'];

export type Listed = { readonly spec: ContainerSpec; readonly status: ContainerStatusDetail | undefined; readonly state: ContainerState | undefined };

/** The containers of a kind in the order of the spec, each with what the platform says of it: nothing, for a template, which runs none. */
export function listedOf(subject: PodSpecSubject, kind: ContainerKind): readonly Listed[] {
  if (subject.mode === 'pod') {
    const { pod } = subject;
    return containersOf(pod, kind).map(({ spec, status }) => ({ spec, status, state: containerStateOf(status?.state, pod.status.phase) }));
  }

  const spec = specOf(subject);
  const specs = kind === 'init' ? spec.initContainers : kind === 'regular' ? spec.containers : spec.ephemeralContainers;
  return (specs ?? []).map((container) => ({ spec: container, status: undefined, state: undefined }));
}

/** The glyph of an entry: the visual the window's store holds for the key, once the page has read the object, and the generic container before. */
function visualOf(visual: string | undefined): NavListItem['visual'] {
  return visual === undefined ? { fallback: 'box' } : { visual, fallback: 'box' };
}

/** A state as an entry draws it: the glyph of its role and the platform's word. Work that waits to start (a Pending Pod or container) is drawn with the clock, work under way with the loader (design 13 SR1). */
function statusOf(role: StateRole, word: string): NonNullable<NavListItem['status']> {
  return role === 'progress' ? { role, label: word, queued: word === 'Pending' } : { role, label: word };
}

/** The list of a Pod or of a template, and the entry the tab opens on. */
export function switcherOf(subject: PodSpecSubject): Switcher {
  const podWord = subject.mode === 'pod' ? podStatusWord(subject.pod) : undefined;
  const podRole = stateRole(podWord);
  const lead: NavListItem = {
    id: POD_ENTRY,
    label: subject.mode === 'pod' ? 'Pod' : 'Template',
    visual: visualOf(objectVisualKey(subject.addressKey)),
    ...(podWord === undefined || podRole === undefined ? {} : { status: statusOf(podRole, podWord) }),
  };
  const listed = KINDS.map((kind) => [kind, listedOf(subject, kind)] as const);
  const entries: SwitcherEntry[] = [{ id: POD_ENTRY, kind: 'pod', name: lead.label }, ...listed.flatMap(([kind, containers]) => containers.map(({ spec }): SwitcherEntry => ({ id: entryIdOf(kind, spec.name), kind, name: spec.name })))];
  const groups: NavListGroup[] = [
    { id: 'lead', items: [lead] },
    ...listed.flatMap(([kind, containers]): NavListGroup[] =>
      containers.length === 0
        ? []
        : [
          {
            id: kind,
            label: CONTAINER_KIND_TITLES[kind],
            ...(kind === 'init' ? { order: 'sequence' as const } : {}),
            items: containers.map(({ spec, state }): NavListItem => ({
              id: entryIdOf(kind, spec.name),
              label: spec.name,
              ...(kind === 'ephemeral' && spec.targetContainerName !== undefined ? { detail: `\u2192 ${spec.targetContainerName}` } : {}),
              visual: visualOf(containerVisualKey(subject.addressKey, kind, spec.name)),
              ...(state === undefined ? {} : { status: statusOf(state.role, state.word) }),
              ...(kind === 'init' && spec.restartPolicy === 'Always' ? { marks: [{ icon: 'repeat' as const, label: 'Sidecar' }] } : {}),
            })),
          },
        ],
    ),
  ];
  // The first container that is failing, in the order they are drawn: an init container that fails keeps the Pod from starting, so it comes before the containers it holds back.
  const failing = listed.flatMap(([kind, containers]) => containers.filter(({ state }) => state?.role === 'error').map(({ spec }) => entryIdOf(kind, spec.name)))[0];
  const first = entries.find((entry) => entry.kind === 'regular');
  return { groups, entries, initial: failing ?? first?.id ?? POD_ENTRY };
}

/** The entry to show: the one that was chosen while the list still has it, and the one the tab opens on when it does not (a container that is gone, a choice that was never made). */
export function resolveSelection(switcher: Switcher, chosen: string | undefined): string {
  return chosen !== undefined && switcher.entries.some((entry) => entry.id === chosen) ? chosen : switcher.initial;
}
