import type { MenuItem } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import type { PanelHostV1, RouteV1 } from '../../contract/v1';
import type { PodDetail } from '../data/object';
import { CONTAINER_KIND_TITLES, containersOf, containerStateOf, type ContainerKind } from '../overview/model';

import { CONTAINER_NOT_STARTED, hasRun, logsUnavailable } from './availability';
import { podLogTarget } from './target';

// The Logs command of a Pod's header: what pressing it does, and why it cannot be pressed. It asks the host, through the panel handle the host gave the page (`ctx.panel`), to open a session in
// ITS Logs tool for this Pod's descriptor (`./target.ts`). A host that predates the handle leaves it absent, and the contract's rule is that a plugin that needs it tests for it: the command
// then says so, in the kit's pattern for a command that cannot be used (it stays where the design puts it, keeps its focus, does nothing, and the reason is its description).

/** Why Logs cannot be pressed on a host that gave the page no panel handle (a host from before P1b-3a): the sentence the contract's spec for this step gives. */
export const NO_PANEL = 'This version of Omniview cannot show logs here.';

export type PodLogsInputs = {
  /** The id the plugin is installed under, which the host tells a page. */
  readonly plugin: string;
  /** What the host gave the page to ask of the bottom panel; absent on a host that predates it. */
  readonly panel: PanelHostV1 | undefined;
  /** The Pod's record as the host holds it, and the decoded Pod the page reads from it. */
  readonly record: HostRecord;
  readonly pod: PodDetail;
  /** The Pod's identity: the namespace and the name its page was asked for. */
  readonly namespace: string;
  readonly name: string;
  /** What the frame calls the connection: the tab's muted qualifier. */
  readonly scope: string;
  /** The page the command is on, which is the Pod's own. */
  readonly route: RouteV1;
};

/** What the header's command needs: the callback, when it cannot be pressed why, and, for a Pod of several containers whose logs can be read, the containers to choose from. Absent members are absent (never `undefined` as a value). */
export type PodLogsCommand = {
  readonly onSelect: () => void;
  readonly disabledReason?: string | undefined;
  /** All containers first, then each container in the groups the Pod page has: the button is then a menu button, and its own press (a host that predates the menu) opens every container. Absent for a Pod of one container, and while Logs cannot be pressed. */
  readonly menu?: readonly MenuItem[] | undefined;
};

const KINDS: readonly ContainerKind[] = ['regular', 'init', 'ephemeral'];

/** How many containers the Pod's spec holds, of every kind. */
const containerCount = ({ spec }: PodDetail): number => (spec.containers?.length ?? 0) + (spec.initContainers?.length ?? 0) + (spec.ephemeralContainers?.length ?? 0);

/**
 * The menu of the Logs button of a Pod of several containers: all of them first (what the press of a Pod with one opens), then a group for each kind of container the Pod has, named as the Pod page names its sections, with a row for each
 * container and the word of its state. A container that never ran has no log to read, so its row is disabled, with the reason. Choosing a container opens a session of that container alone.
 */
function logsMenu(pod: PodDetail, open: (container?: string) => void): readonly MenuItem[] {
  const groups = KINDS.flatMap((kind): MenuItem[] => {
    const items = containersOf(pod, kind).flatMap(({ spec: { name }, status }): MenuItem[] => {
      if (name === '') {
        return [];
      }

      const ran = hasRun(status);
      const state = containerStateOf(status?.state, pod.status.phase)?.word;
      return [
        {
          kind: 'action',
          id: `logs:${kind}:${name}`,
          label: name,
          icon: 'box',
          ...(state === undefined ? {} : { metadata: state }),
          ...(ran ? {} : { disabled: CONTAINER_NOT_STARTED }),
          onSelect: () => {
            if (ran) open(name);
          },
        },
      ];
    });
    return items.length === 0 ? [] : [{ kind: 'group', id: `logs:${kind}`, label: CONTAINER_KIND_TITLES[kind], items }];
  });
  return [{ kind: 'action', id: 'logs:all', label: 'All containers', icon: 'scroll-text', onSelect: () => open() }, { kind: 'separator', id: 'logs:separator' }, ...groups];
}

/**
 * The Logs command of one Pod. The host's reason comes first: a host that cannot show logs cannot show them when the Pod has started a container either. Pressing it again for the same Pod asks the host again with the same descriptor id; what the
 * host does with a Pod that already has a session is the host's (P1b-3a opens another, as a twin: see the status file of this step). A Pod of one container opens its logs from the press. A Pod of several offers its containers as the menu of the
 * button, and the press of an older host, which draws the button plain, opens them all.
 */
export function podLogsCommand({ panel, pod, ...target }: PodLogsInputs): PodLogsCommand {
  const reason = panel === undefined ? NO_PANEL : logsUnavailable(pod);
  const open = (container?: string) => {
    if (panel === undefined || reason !== undefined) {
      return;
    }

    // `undefined` is the host saying it could not (the plugin is not live, the stream could not be made): its console has the reason, and there is no surface for a plugin to say more.
    panel.logs.open(podLogTarget({ ...target, container }));
  };
  const menu = reason === undefined && containerCount(pod) > 1 ? logsMenu(pod, open) : undefined;
  return {
    onSelect: () => {
      open();
    },
    ...(reason === undefined ? {} : { disabledReason: reason }),
    ...(menu === undefined ? {} : { menu }),
  };
}
