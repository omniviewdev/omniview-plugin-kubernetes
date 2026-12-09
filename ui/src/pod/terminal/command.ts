import type { MenuItem, PageHeaderCommand, PageOperation } from '@omniviewdev/kit';
import { extensionRootOf, resourceVisualKey } from '@omniviewdev/runtime/ui/v1';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { PanelHostV1 } from '../../contract/v1';
import type { LocatedObject } from '../../extensions/object';
import { podDefinition } from '../../kinds/pods/definition';
import { CONTAINER_KIND_TITLES } from '../../podspec/containers';
import type { PaneAction } from '../../podspec/tab/actions';
import { podDetail } from '../data/object';
import { PART_CATEGORY } from '../overview/model';

import { shellContainers, type RunningContainer } from './containers';

export type PodShellCommand = {
  readonly button: PageHeaderCommand;
  readonly operation?: PageOperation;
  /** The Shell button of one container, as the Containers tab draws it in the header of that container: the row of that container in the menu, with the same launch, the same fences and the same reasons. None for a container the exec backend refuses (an init or a debug container) once the Pod is known. */
  readonly container: (name: string) => PaneAction | undefined;
};

const NO_TERMINAL = 'This version of Omniview cannot open a Pod shell.';
const NO_WITNESS = 'Shell needs a verified, current Pod in this connection.';
const NO_RUNNING = 'This Pod has no verified running container.';

/** No Pod shell without the original attested record. A Pod with one regular container opens its shell from the button; one with several offers them as the menu of the button. */
export function usePodShell(
  terminal: PanelHostV1['terminal'],
  object: LocatedObject | undefined,
): PodShellCommand {
  'use no memo'; // Re-read the host witness on every source render even if Kubernetes' record is unchanged.
  const record = object?.record;
  const witness = terminal && record ? extensionRootOf?.(record) : undefined;
  const lease = useMemo(() => ({ terminal, record, witness }), [terminal, record, witness]);
  const active = useRef<typeof lease | undefined>(undefined);
  const [failed, setFailed] = useState<typeof lease>();
  useLayoutEffect(() => {
    active.current = lease;
    return () => {
      active.current = undefined;
    };
  }, [lease]);

  const pod = witness && record ? podDetail(record) : undefined;
  const choices = useMemo(() => (pod ? shellContainers(pod) : []), [pod]);
  const sole = pod?.spec.containers?.length === 1 ? choices[0]?.target : undefined;
  const unavailable = !terminal ? NO_TERMINAL : !witness ? NO_WITNESS : undefined;
  const disabledReason = unavailable ?? (!choices.some(({ target }) => target !== undefined) ? NO_RUNNING : undefined);

  const open = useCallback(
    (target: RunningContainer) => {
      // A stale button, an unmounted page, or an invalidated native witness cannot start a session.
      if (
        active.current !== lease ||
        !record ||
        !terminal ||
        !witness ||
        extensionRootOf?.(record) !== witness
      )
        return;
      const { address } = record.record.reference;
      const namespace = address.scope[0]?.value;
      if (!namespace) return;
      setFailed(undefined);
      const failedOpen = () => {
        if (active.current === lease) setFailed(lease);
      };
      try {
        void terminal
          .open({
            record,
            route: {
              page: podDefinition.detail.page,
              params: { namespace, name: address.id, ...target },
            },
            params: target,
            // A shell is always in one container, so its tab is named for it as a log session of one container is (`logs/target.ts`): what tells sessions apart goes last. The name rides in `title`, never in the route (`menu.ts` verifies its exact fields)
            // or in the selectors (the host sends them to the exec backend).
            title: `${address.id}/${target.container}`,
          })
          .catch(failedOpen);
      } catch {
        failedOpen();
      }
    },
    [lease, record, terminal, witness],
  );

  // The menu is one group with a row for each regular container, the containers being the button's and not the overflow menu's; a container that no shell opens in is listed, disabled, with its reason. It is rebuilt only when what it
  // draws or what it calls changes, so an open one is not dismissed by a render that changed neither.
  const several = (pod?.spec.containers?.length ?? 0) > 1;
  const addressKey = record?.addressKey;
  const menu = useMemo(
    (): readonly MenuItem[] | undefined =>
      several && !disabledReason
        ? [
            {
              kind: 'group',
              id: 'shell:containers',
              label: CONTAINER_KIND_TITLES.regular,
              items: choices.map(
                ({ container, state, target, reason }): MenuItem => ({
                  kind: 'action',
                  id: `shell:${container}`,
                  label: container,
                  icon: 'box',
                  ...(addressKey === undefined ? {} : { visual: { visual: resourceVisualKey(addressKey, [PART_CATEGORY.regular, container]) } }),
                  ...(state === undefined ? {} : { metadata: state }),
                  ...(reason === undefined ? {} : { disabled: reason }),
                  onSelect: () => {
                    if (target) open(target);
                  },
                }),
              ),
            },
          ]
        : undefined,
    [several, disabledReason, choices, open, addressKey],
  );

  // A container's button says the reason of the whole command first (no terminal handle, no verified Pod: then the Pod is not known and every container is asked for), then the reason of its own row.
  const container = useCallback(
    (name: string): PaneAction | undefined => {
      if (pod === undefined) {
        return { onSelect: () => undefined, disabledReason: unavailable ?? NO_WITNESS };
      }

      const choice = choices.find((candidate) => candidate.container === name);
      if (choice === undefined) {
        return undefined;
      }

      const reason = unavailable ?? choice.reason;
      return {
        onSelect: () => {
          if (choice.target) open(choice.target);
        },
        ...(reason === undefined ? {} : { disabledReason: reason }),
      };
    },
    [pod, choices, unavailable, open],
  );

  return {
    button: {
      id: 'shell',
      label: 'Shell',
      onSelect: () => {
        // A host that predates the target menus draws a command that has a `menu` as the plain button and presses it: with several containers that chooses none.
        if (!disabledReason && sole) open(sole);
      },
      ...(disabledReason ? { disabledReason } : {}),
      ...(menu ? { menu } : {}),
    },
    container,
    ...(failed === lease
      ? {
          operation: {
            state: 'failed',
            title: 'Open shell',
            text: 'The host could not open a shell for this Pod and container.',
            onDismiss: () => setFailed(undefined),
          },
        }
      : {}),
  };
}
