import type { MenuItem } from '@omniviewdev/kit';
import type { PanelHostV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { logsCommand, NO_PANEL, type LogsCommand } from '../../logs/command';
import { CONTAINER_KIND_TITLES, type ContainerKind } from '../../podspec/containers';
import type { PaneAction } from '../../podspec/tab/actions';
import { containerVisualKey } from '../../podspec/visual';
import type { ContainerStatusDetail, PodDetail } from '../data/object';
import { containersOf, containerStateOf } from '../overview/model';

import { CONTAINER_NOT_STARTED, hasRun, logsUnavailable } from './availability';
import { podLogTarget } from './target';

// The Logs command of a Pod's header: what pressing it does, and why it cannot be pressed. It asks the host, through the panel handle the host gave the page (`ctx.panel`), to open a session in ITS Logs tool for this
// Pod's descriptor (`./target.ts`). The press, and the reason of a host that predates the handle, are the shared command's (`../../logs/command.ts`): what is the Pod's is when it has no logs, a Pod no container of which has started.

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

/** What the header's command needs: the shared command's (the callback, and when it cannot be pressed why) and, for a Pod of several containers whose logs can be read, the containers to choose from. The menu is absent (never `undefined` as a value) for a Pod of one container, and while Logs cannot be pressed. */
export type PodLogsCommand = LogsCommand & {
  /** All containers first, then each container in the groups the Pod page has: the button is then a menu button, and its own press (a host that predates the menu) opens every container. */
  readonly menu?: readonly MenuItem[] | undefined;
  /** The Logs button of one container, as the Containers tab draws it in the header of that container: what its row in the menu does, and when it cannot be pressed, what the row says. */
  readonly container: (name: string) => PaneAction;
};

const KINDS: readonly ContainerKind[] = ['regular', 'init', 'ephemeral'];

/** How many containers the Pod's spec holds, of every kind. */
const containerCount = ({ spec }: PodDetail): number => (spec.containers?.length ?? 0) + (spec.initContainers?.length ?? 0) + (spec.ephemeralContainers?.length ?? 0);

/**
 * The menu of the Logs button of a Pod of several containers: all of them first (what the press of a Pod with one opens), then a group for each kind of container the Pod has, named as the Pod page names its sections, with a row for each
 * container and the word of its state, drawn with the container's visual (a part of the Pod). A container that never ran has no log to read, so its row is disabled, with the reason. Choosing a container opens the Pod's session with a
 * selection that pins that container.
 */
function logsMenu(pod: PodDetail, addressKey: string, open: (container?: string) => void): readonly MenuItem[] {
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
          visual: { visual: containerVisualKey(addressKey, kind, name) },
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

/** What kind each container of the Pod is, by its name in the spec: what the sources of its logs are keyed as parts of the Pod by. Read when a target is made (a press), not when the page renders. */
const kindsOf = (pod: PodDetail): ReadonlyMap<string, ContainerKind> => new Map(KINDS.flatMap((kind) => containersOf(pod, kind).map(({ spec: { name } }) => [name, kind] as const)));

/** What the status of the Pod says of one container of it, of any kind: nothing for a name the Pod does not list. */
const statusOf = (pod: PodDetail, name: string): ContainerStatusDetail | undefined => KINDS.flatMap((kind) => containersOf(pod, kind)).find(({ spec }) => spec.name === name)?.status;

const NOTHING = (): void => undefined;

/**
 * The Logs command of one Pod. The host's reason comes first: a host that cannot show logs cannot show them when the Pod has started a container either. Pressing it again for the same Pod asks the host again with the same descriptor id;
 * what the host does with a Pod that already has a session is the host's: it shows that session and does not open another (A22). A Pod of one container opens its logs from the press. A Pod of several offers its containers as the menu of the
 * button, and the press of an older host, which draws the button plain, opens them all.
 */
export function podLogsCommand({ panel, pod, ...target }: PodLogsInputs): PodLogsCommand {
  const command = logsCommand(panel, logsUnavailable(pod) ?? (() => podLogTarget({ ...target, kinds: kindsOf(pod) })));
  // The menu and the button of a container open the same descriptor with one container, or none: what the press does.
  const open = (container?: string): void => {
    panel?.logs.open(podLogTarget({ ...target, container, kinds: kindsOf(pod) }));
  };
  // The host's reason comes first, as it does for the whole command; then the container's own: a container that never ran has no log to read, whether or not another one has.
  const container = (name: string): PaneAction =>
    panel === undefined
      ? { onSelect: NOTHING, disabledReason: NO_PANEL }
      : hasRun(statusOf(pod, name))
        ? { onSelect: () => { open(name); } }
        : { onSelect: NOTHING, disabledReason: CONTAINER_NOT_STARTED };
  if (panel === undefined || command.disabledReason !== undefined || containerCount(pod) < 2) {
    return { ...command, container };
  }

  return { ...command, menu: logsMenu(pod, target.record.addressKey, open), container };
}
