import type { PageHeaderCommand, PageOperation } from '@omniviewdev/kit';
import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as host from '@omniviewdev/runtime/ui/v2';
import { callAction, extensionRootOf, jsonToValue, valueToJSON, type ActionOutcome, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { focusPressed } from '../../focusPressed';
import { specMember } from '../../forward/body';
import { isObject } from '../../kinds/object';
import { podDefinition } from '../../kinds/pods/definition';
import type { PaneAction } from '../../podspec/tab/actions';
import { podDetail, type PodDetail } from '../data/object';
import { runningContainers } from '../terminal/containers';

import { DebugSheet, type DebugAccess, type DebugMode } from './DebugSheet';

// Debug a container: one action on a Pod, and on a running container of it. A small form asks for an image and the container to inspect (`DebugSheet.tsx`); everything else is the object on screen's. "Start debugging" opens a terminal in that
// press (the host opens one only from a user action) on a debug container that is not there yet, and then adds it (`debug-start`): the plugin's backend holds the terminal until the container runs and starts its shell
// (`pkg/plugin/exec/pod_shell_session.go`). What stops the container from running is said in the terminal; what stops it from being added is said there and in the header's operation slot.

/** The access is which action runs: the host's question is the action's, and Root's says what Root gives. */
export const DEBUG_START_ACTIONS: Readonly<Record<DebugMode, string>> = { restricted: 'debug-start', root: 'debug-start-root' };
export const DEBUG_ACCESS_ACTION = 'kubernetes.debug-access.v1';
export const DEBUG_CANCEL_ACTION = 'kubernetes.debug-cancel.v1';

const NO_TERMINAL = 'This version of Omniview cannot open a terminal.';
const NO_WITNESS = 'Debugging needs a verified, current Pod in this connection.';
const NO_ACTIONS = 'Debugging needs a newer Omniview.';
const STATIC_POD = 'A static Pod cannot be debugged.';
const NO_RUNNING = 'Debugging needs a running container.';
const NO_SHELL = 'The host could not open a terminal, so no debug container was added.';

const NOT_ADDED: Readonly<Partial<Record<string, string>>> = {
  FORBIDDEN: 'You may not add a debug container to this Pod.',
  CONFLICT: 'The Pod was replaced. Open it again to debug the new one.',
  NOT_FOUND: 'The Pod no longer exists.',
  INVALID_REQUEST: 'The cluster refused the debug container. Check the image name and the target container.',
};
/** A refusal of Pod Security, or of a Pod that shares the node's: Restricted is advice only to who chose Root. */
const NOT_ALLOWED: Readonly<Record<DebugMode, string>> = {
  root: 'This Pod or its namespace does not allow root access. Choose Restricted.',
  restricted: 'This namespace’s Pod Security standard does not allow a debug container in this Pod.',
};
const UNKNOWN_OUTCOME = 'The debug container may not have been added. Check the Pod before you try again.';

/** A static Pod is the kubelet's, and the API server takes no debug container for its mirror. */
function isStatic({ metadata }: PodDetail): boolean {
  const source = metadata.annotations['kubernetes.io/config.source'];
  return metadata.annotations['kubernetes.io/config.mirror'] !== undefined || (source !== undefined && source !== 'api');
}

/** Why the Pod takes no root container, or nothing when it does. The backend refuses one the same (`pod_debug.go`). */
function noRootReason(record: HostRecord | undefined): string | undefined {
  if (record === undefined) return undefined;
  if (specMember(record, 'hostPID') === true) return 'This Pod shares the node’s processes: root here would be root on the node.';
  return specMember(record, 'hostNetwork') === true ? 'This Pod uses the node’s network: root here could capture the node’s traffic.' : undefined;
}

/** Why the outcome of the addition is no addition, or nothing for one that is. A person who stopped it is told nothing. */
function notAdded(outcome: ActionOutcome, mode: DebugMode): string | undefined {
  switch (outcome.status) {
    case 'ok':
    case 'cancelled':
      return undefined;
    case 'denied':
      return 'The debug container was not added: it was not approved.';
    case 'error':
      // A rule's refusal is told in the backend's sentence (`pod_debug.go`): who refused, and no missing right.
      if (outcome.code === 'INVALID_INPUT') return outcome.message;
      return outcome.code === 'UNSUPPORTED' ? NOT_ALLOWED[mode] : NOT_ADDED[outcome.code ?? ''] ?? UNKNOWN_OUTCOME;
  }
}

async function accessOf(pluginID: string, { route, record }: HostRecord, signal: AbortSignal): Promise<DebugAccess | undefined> {
  const answer = valueToJSON(await callAction({ pluginID, signal, request: { route, reference: record.reference, action: DEBUG_ACCESS_ACTION, input: jsonToValue({}) } }));
  return isObject(answer) && typeof answer.add === 'boolean' && typeof answer.shell === 'boolean' ? { add: answer.add, shell: answer.shell } : undefined;
}

export type DebugContainerCommand = {
  readonly button: PageHeaderCommand;
  /** The Debug button of one container, as the Containers tab draws it in the header of a regular container. */
  readonly container: (name: string) => PaneAction | undefined;
  /** The form, for the page's layer. */
  readonly dialog?: ReactNode;
  readonly operation?: PageOperation | undefined;
};

type Asked = { readonly incarnation: string | undefined; readonly namespace: string; readonly pod: string; readonly target: string };

export type DebugContainerInputs = {
  readonly plugin: string;
  readonly terminal: PanelHostV1['terminal'];
  /** The verified, current record of the Pod on screen; absent while the page has none. */
  readonly record: HostRecord | undefined;
  /** Mount with the form open: a list row's entry. */
  readonly opened?: boolean;
};

/** What of the Pod on screen a debug container can be added to, and why none can. */
function debuggable(terminal: PanelHostV1['terminal'], record: HostRecord | undefined): { readonly pod: PodDetail | undefined; readonly targets: readonly string[]; readonly reason: string | undefined } {
  const witness = terminal && record ? extensionRootOf?.(record) : undefined;
  const pod = witness && record ? podDetail(record) : undefined;
  const targets = pod ? runningContainers(pod).map(({ container }) => container) : [];
  const reason = terminal === undefined ? NO_TERMINAL
    : pod === undefined ? NO_WITNESS
      : typeof host.runAction !== 'function' ? NO_ACTIONS
        : isStatic(pod) ? STATIC_POD
          : targets.length === 0 ? NO_RUNNING
            : undefined;
  return { pod, targets, reason };
}

/** Why the Debug entry of a Pod cannot be pressed, or nothing when it can. */
export const debugReason = (terminal: PanelHostV1['terminal'], record: HostRecord): string | undefined => debuggable(terminal, record).reason;

export function useDebugContainer({ plugin, terminal, record, opened = false }: DebugContainerInputs): DebugContainerCommand {
  'use no memo'; // The host can renew a record's witness without the record changing: read it on every render.
  const { pod, targets, reason } = debuggable(terminal, record);
  // A row's entry mounts the form open, for the first container that runs.
  const [asked, setAsked] = useState<Asked | undefined>(() => (opened && record !== undefined && reason === undefined
    ? { incarnation: record.record.reference.incarnation, namespace: record.record.reference.address.scope[0]?.value ?? '', pod: record.record.reference.address.id, target: targets[0] ?? '' }
    : undefined));
  const [failed, setFailed] = useState<{ readonly incarnation: string | undefined; readonly words: string }>();
  // What "Start debugging" runs once the form is gone. A Sheet gives the focus back to its opener as it closes, so a terminal opened while it is up would lose the focus to that button. The press is still the person's: the host
  // asks the window whether one is under way, which lasts past the commit that closes the form.
  const pressed = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const run = pressed.current;
    if (asked === undefined && run !== undefined) {
      pressed.current = undefined;
      // The Sheet restores the focus in a microtask it queued as it left: this one runs after it.
      queueMicrotask(run);
    }
  }, [asked]);

  const ask = (target: string) => {
    if (reason !== undefined || record === undefined || pod === undefined) return;
    focusPressed();
    setAsked({ incarnation: record.record.reference.incarnation, namespace: record.record.reference.address.scope[0]?.value ?? '', pod: record.record.reference.address.id, target });
  };

  async function start(current: HostRecord, shells: NonNullable<PanelHostV1['terminal']>, image: string, targetContainerName: string, access: DebugMode) {
    const { address, incarnation } = current.record.reference;
    const namespace = address.scope[0]?.value ?? '';
    const name = `debugger-${crypto.randomUUID().slice(0, 8)}`;
    const params = { container: name, containerID: 'pending', containerRestart: '0' };
    setFailed(undefined);
    const fail = (words: string) => {
      setFailed({ incarnation, words });
    };
    try {
      // The terminal first: nothing is awaited before it, and the Pod has not changed yet, so the host admits the record on screen.
      await shells.open({ record: current, route: { page: podDefinition.detail.page, params: { namespace, name: address.id, ...params } }, params, title: `${address.id}/${name}` });
    } catch {
      fail(NO_SHELL);
      return;
    }

    // "Start debugging" was the yes (`reviewed`): the host asks no second question, but where its own rules need one.
    const outcome = await host.runAction({ pluginID: plugin, reviewed: true, request: { route: current.route, reference: current.record.reference, action: DEBUG_START_ACTIONS[access], input: jsonToValue({ name, image, targetContainerName }) } });
    if (outcome.status === 'ok') return;
    const words = notAdded(outcome, access);
    if (words !== undefined) fail(words);
    // The terminal waits for a container that is not coming: the backend that holds it is told. It may know already, and a call that fails leaves the terminal to end by itself.
    void callAction({ pluginID: plugin, request: { route: current.route, reference: current.record.reference, action: DEBUG_CANCEL_ACTION, input: jsonToValue({ name }) } }).catch(() => undefined);
  }

  const container = (name: string): PaneAction | undefined => {
    if (pod !== undefined && !(pod.spec.containers ?? []).some((candidate) => candidate.name === name)) {
      return undefined;
    }

    const why = reason ?? (targets.includes(name) ? undefined : NO_RUNNING);
    return { onSelect: () => { if (why === undefined) ask(name); }, ...(why === undefined ? {} : { disabledReason: why }) };
  };

  const button: PageHeaderCommand = {
    id: 'debug',
    label: 'Debug…',
    onSelect: () => { ask(targets[0] ?? ''); },
    ...(reason === undefined ? {} : { disabledReason: reason }),
  };

  const replaced = asked !== undefined && record !== undefined && record.record.reference.incarnation !== asked.incarnation;
  const dialog = asked === undefined ? undefined : (
    <DebugSheet
      namespace={asked.namespace}
      pod={asked.pod}
      target={asked.target}
      targets={targets}
      noRoot={noRootReason(record)}
      access={async (signal) => (record === undefined ? undefined : accessOf(plugin, record, signal))}
      blocked={replaced ? 'This Pod was replaced. Close this and try again.' : reason}
      onStart={(image, target, mode) => {
        // The record of this render: the one the host has a witness of now.
        if (record === undefined || terminal === undefined || replaced || reason !== undefined) return;
        pressed.current = () => void start(record, terminal, image, target, mode);
        setAsked(undefined);
      }}
      onClose={() => { setAsked(undefined); }}
    />
  );

  const operation: PageOperation | undefined = failed === undefined || (record !== undefined && record.record.reference.incarnation !== failed.incarnation)
    ? undefined
    : { title: 'Debug container', state: 'failed', text: failed.words, onDismiss: () => { setFailed(undefined); } };

  return { button, container, ...(dialog === undefined ? {} : { dialog }), ...(operation === undefined ? {} : { operation }) };
}
