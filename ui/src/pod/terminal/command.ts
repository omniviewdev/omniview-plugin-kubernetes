import type { MenuAction, MenuItem, PageHeaderCommand, PageOperation } from '@omniviewdev/kit';
import type { PanelHostV1, ResourceShellRequestV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { LocatedObject } from '../../extensions/object';
import { podDefinition } from '../../kinds/pods/definition';
import { CONTAINER_KIND_TITLES } from '../../podspec/containers';
import type { PaneAction } from '../../podspec/tab/actions';
import { containerVisualKey } from '../../podspec/visual';
import { podDetail } from '../data/object';

import { shellContainers, type RunningContainer, type ShellContainer, type ShellKind } from './containers';

export type PodShellCommand = {
  readonly button: PageHeaderCommand;
  readonly operation?: PageOperation;
  /** The Shell button of one container, as the Containers tab draws it in the header of that container: the row of that container in the menu, with the same launch, the same fences and the same reasons. None for a container the menu does not list (an init container, or a debug container that does not run) once the Pod is known. */
  readonly container: (name: string) => PaneAction | undefined;
};

export const NO_TERMINAL = 'This version of Omniview cannot open a Pod shell.';
export const NO_WITNESS = 'Shell needs a verified, current Pod in this connection.';
export const NO_RUNNING = 'This Pod has no verified running container.';
export const SHELL_FAILED = 'The host could not open a shell for this Pod and container.';

/** What the host is asked for a shell in one running container of the Pod the record holds: nothing for a record with no namespace. */
export function shellRequest(record: HostRecord, target: RunningContainer): ResourceShellRequestV1 | undefined {
  const { address } = record.record.reference;
  const namespace = address.scope[0]?.value;
  return namespace
    ? {
        record,
        route: {
          page: podDefinition.detail.page,
          params: { namespace, name: address.id, ...target },
        },
        params: target,
        // A shell is always in one container, so its tab is named for it as a log session of one container is (`logs/target.ts`): what tells sessions apart goes last. The name rides in `title`, never in the route (`menu.ts` verifies its exact fields)
        // or in the selectors (the host sends them to the exec backend).
        title: `${address.id}/${target.container}`,
      }
    : undefined;
}

/** The group that holds the containers in the Shell menu of a Pod of several. */
export const SHELL_GROUP = { kind: 'group', id: 'shell:containers', label: CONTAINER_KIND_TITLES.regular } as const;
const DEBUG_GROUP = { kind: 'group', id: 'shell:debug', label: CONTAINER_KIND_TITLES.ephemeral } as const;

/** The row of one container in that menu, but for what choosing it does: a container that no shell opens in is listed, disabled, with its reason. */
export function shellEntry({ container, state, reason }: ShellContainer, addressKey: string | undefined, kind: ShellKind = 'regular'): Omit<MenuAction, 'onSelect'> {
  return {
    kind: 'action',
    id: `shell:${container}`,
    label: container,
    icon: 'box',
    ...(addressKey === undefined ? {} : { visual: { visual: containerVisualKey(addressKey, kind, container) } }),
    ...(state === undefined ? {} : { metadata: state }),
    ...(reason === undefined ? {} : { disabled: reason }),
  };
}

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
  const debugging = useMemo(() => (pod ? shellContainers(pod, 'ephemeral') : []), [pod]);
  const sole = pod?.spec.containers?.length === 1 && debugging.length === 0 ? choices[0]?.target : undefined;
  const unavailable = !terminal ? NO_TERMINAL : !witness ? NO_WITNESS : undefined;
  const disabledReason = unavailable ?? (debugging.length === 0 && !choices.some(({ target }) => target !== undefined) ? NO_RUNNING : undefined);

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
      const request = shellRequest(record, target);
      if (!request) return;
      setFailed(undefined);
      const failedOpen = () => {
        if (active.current === lease) setFailed(lease);
      };
      try {
        void terminal.open(request).catch(failedOpen);
      } catch {
        failedOpen();
      }
    },
    [lease, record, terminal, witness],
  );

  // The menu is a group with a row for each regular container and, where debug containers run, a group of those, the containers being the button's and not the overflow menu's. It is rebuilt only when what it draws or what it calls changes, so an open
  // one is not dismissed by a render that changed neither.
  const several = (pod?.spec.containers?.length ?? 0) > 1 || debugging.length > 0;
  const addressKey = record?.addressKey;
  const menu = useMemo(
    (): readonly MenuItem[] | undefined => {
      if (!several || disabledReason) return undefined;
      const group = (kind: ShellKind, listed: readonly ShellContainer[]): MenuItem => ({
        ...(kind === 'regular' ? SHELL_GROUP : DEBUG_GROUP),
        items: listed.map((choice): MenuItem => ({ ...shellEntry(choice, addressKey, kind), kind: 'action', onSelect: () => { if (choice.target) open(choice.target); } })),
      });
      return [group('regular', choices), ...(debugging.length === 0 ? [] : [group('ephemeral', debugging)])];
    },
    [several, disabledReason, choices, debugging, open, addressKey],
  );

  // A container's button says the reason of the whole command first (no terminal handle, no verified Pod: then the Pod is not known and every container is asked for), then the reason of its own row.
  const container = useCallback(
    (name: string): PaneAction | undefined => {
      if (pod === undefined) {
        return { onSelect: () => undefined, disabledReason: unavailable ?? NO_WITNESS };
      }

      const choice = [...choices, ...debugging].find((candidate) => candidate.container === name);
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
    [pod, choices, debugging, unavailable, open],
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
            text: SHELL_FAILED,
            onDismiss: () => setFailed(undefined),
          },
        }
      : {}),
  };
}
