import type { MenuItem, PageHeaderMenuItem, PageOperation } from '@omniviewdev/kit';
import type { PanelHostV1, PortForwardRequestV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import type { PaneAction } from '../podspec/tab/actions';

import { labelOf, type ForwardPort } from './ports';

// The Forward port entries of a resource's page (PF3), for every kind that has ports to forward: a Pod, the workloads that make Pods and a Service. The mock puts `port-forward` in the menu of the page's header (MOCK k8s-resource.js:560, `LAYOUT.Pod`:
// menu ['port-forward', 'debug', 'events', 'copy'], labelled 'Forward port…' at :528) and opens a dialog from it (k8s-forwards.js:280-295): a Remote port to choose among the ports the resource declares (`declaredPorts`, :27-36), a Local port to type
// ("Leave empty for a free port."), "Start forward" and the errors in the dialog. A page of this plugin has no place to mount a dialog from a header command: the header is the host's and is drawn from data (`DetailView.commands`, whose overflow entries
// run or open a submenu), and the page is given no surface of its own. So THIS slice takes the dialog's choice into the menu: a resource that declares one TCP port has one entry for it, and a resource that declares several has ONE entry, Forward port, that
// opens a submenu of them (in a group for each container, when the resource has several); pressing a port asks the host to forward it. Left out, for a later slice that needs a host mount slot: the Remote port Select, the Local port field (the host takes
// a free local port and its Ports tool says which) and the errors in the dialog, which are said in the header's operation slot instead (`DetailView.operation`, the kit's `PageOperation`) in the host's own words: it says it is forwarding while the host
// works, says what the host refused with and can be dismissed, and is at rest once the host has answered (the host then shows its Ports tool).
//
// The call to the host is made IN THE PRESS, before anything is awaited: the host starts a forward only from a user action (a click, a key press) and reads it at the call, and the action that made a press lasts a few seconds.
// An entry that cannot be pressed because the host is starting a forward says why as its `disabled` reason (the Menu's tip). A resource with no TCP port to forward and a host that gave the page no `ctx.panel.ports` have no entry at all, and a
// kind's page says what it offers in their place (the Pod's menu keeps its unavailable `Forward port…`, `../pod/overview/commands.ts`; a workload's and a Service's say why).

type Ports = NonNullable<PanelHostV1['ports']>;

/** Why a forward cannot start on a host that gave the page no ports member: it predates the forwarding of ports, or the page is read in no connection. */
export const NO_FORWARDING = 'This version of Omniview cannot forward ports here.';

/** Why a forward cannot start while the page has no verified, current record of the resource to name it by: the page reads it again, or has lost it. `kind` is the Kind as the API spells it (`Deployment`). */
export function needsCurrent(kind: string): string {
  return `Forward port needs the current ${kind} in this connection.`;
}

/** What the page says when the host's refusal has no words of its own that a person can read: the page's own, and no guess at the cause. */
const COULD_NOT_START = 'The host could not start the forward.';

/** The words of a refusal: the host's own when it refused (a page tells the host's typed error by its name, `PortForwardError`, because it cannot import its class), and the page's own for any other rejection, whose text is not for a person. */
function wordsOf(error: unknown): string {
  return error instanceof Error && error.name === 'PortForwardError' && error.message.trim() !== '' ? error.message : COULD_NOT_START;
}

/** What the forward is at, for the header's operation slot: at rest, under way for a port, or refused for a port in the host's words. */
type Forwarding =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly port: number }
  | { readonly kind: 'refused'; readonly port: number; readonly words: string };

const IDLE: Forwarding = { kind: 'idle' };

export type ForwardInputs = {
  /** What the host gave the page to ask of the bottom panel; absent on a host that predates it, and its `ports` member is absent on a host that predates the forwarding of ports. */
  readonly panel: PanelHostV1 | undefined;
  /** The resource's record as the host holds it: the verified, current one of the page; absent while the page reads it. The forwarder takes the resource's name and namespace from the record's reference. */
  readonly record: HostRecord | undefined;
  /** The resource's name, as its page was asked for: the id the host knows the request's resource by. */
  readonly name: string;
  /** The plugin's key for the kind of resource it is (`k8s:apps/deployments`), which says which of its forwarders takes the request. */
  readonly resourceKey: string;
  /** The ports the host can forward for the resource, in the order its menu lists them: none when the page offers none (a Pod that does not run, a workload with no pod to reach). */
  readonly declared: readonly ForwardPort[];
  /** Whether the resource has several containers: a flat entry then says its container, and the ports of a submenu are in a group for each one. A port with no container (a Service's) is in none. */
  readonly grouped?: boolean;
  /** The body the request carries, made from the record when an entry is pressed, for a forwarder that reads the resource's own fields (a workload's reads its selector). The request carries none when this is absent: a Pod's forwarder needs only its reference. */
  readonly resourceData?: ((record: HostRecord) => Value) | undefined;
};

/** What the page gives the header for forwarding a port: the menu's entries (none when no port can be forwarded, one flat entry for one port, ONE submenu entry for several) and the operation the header's slot shows (none at rest). */
export type ForwardCommand = {
  readonly entries: readonly PageHeaderMenuItem[];
  readonly operation?: PageOperation | undefined;
  /** The Forward button of one port of one container, as the Containers tab draws it beside the port: the entry of that port, which says what the entry says while the host works. None for a port the host cannot forward (not TCP, not of a regular container, not declared), for a resource the page offers none for, and where the host offers no forwarding. */
  readonly port: (container: string, port: number) => PaneAction | undefined;
};

/**
 * The overflow menu's entries for the ports a resource declares: none for none; for one port, one flat entry that says its container when the resource has several; for several, ONE submenu entry, Forward port, with an action for each port, in a
 * group named for its container when the resource has several (the labels then do not say it). `disabled` is the reason the ports cannot be pressed now, or `false`.
 */
function entriesOf(declared: readonly ForwardPort[], grouped: boolean, disabled: string | false, start: (port: ForwardPort) => void): readonly PageHeaderMenuItem[] {
  const [only, ...more] = declared;
  if (only === undefined) {
    return [];
  }

  if (more.length === 0) {
    return [{ id: 'forward-port:0', label: `${labelOf(only)}${grouped && only.container !== undefined ? ` in ${only.container}` : ''}`, onSelect: () => { start(only); }, disabled }];
  }

  const actions = declared.map((port, index): MenuItem => ({ kind: 'action', id: `forward-port:${String(index)}`, label: labelOf(port), onSelect: () => { start(port); }, disabled }));
  const items: readonly MenuItem[] = grouped
    ? [...new Set(declared.flatMap(({ container }) => (container === undefined ? [] : [container])))].map((container): MenuItem => ({
      kind: 'group',
      id: `forward-port:container:${container}`,
      label: container,
      items: actions.filter((_, index) => declared[index]?.container === container),
    }))
    : actions;
  return [{ id: 'forward-port', label: 'Forward port', items }];
}

/**
 * The request that asks the host to forward one port of the resource that `target` is the record of: the resource's id, its key and its reference, the port, and TCP (the host forwards no other), and a body only when the resource's forwarder reads
 * one. It names no local port: the host takes a free one, and its Ports tool says which. It is made apart from the hook's press because the React Compiler leaves a hook that has a conditional inside a `try` as it is, and this hook is compiled so
 * that its entries are the same array while their inputs are the same.
 */
function requestOf({ name, resourceKey, resourceData }: Pick<ForwardInputs, 'name' | 'resourceKey' | 'resourceData'>, target: HostRecord, port: number): PortForwardRequestV1 {
  return {
    resourceId: name,
    resourceKey,
    reference: target.record.reference,
    ...(resourceData === undefined ? {} : { resourceData: resourceData(target) }),
    remotePort: port,
    protocol: 'TCP',
  };
}

/**
 * The Forward port entries of one resource's page and the state of the forward they start. An entry asks the host, through the panel handle (`ctx.panel.ports.forward`), to forward one declared port of the resource: the resource is named by the
 * reference the host holds of it (the forwarders read its name and namespace from it, and the host takes the plugin, the connection and the route from the page), and by a body only for a forwarder that reads one (`resourceData`: the host bounds it, and
 * the record's own can pass the bound, so a page sends the part its forwarder reads). Only one forward is under way at a time: the entries cannot be pressed while the host works.
 */
export function useForward({ panel, record, name, resourceKey, declared, grouped = false, resourceData }: ForwardInputs): ForwardCommand {
  const [forwarding, setForwarding] = useState<Forwarding>(IDLE);
  const ports = panel?.ports;

  async function start(host: Ports, target: HostRecord, { port }: ForwardPort) {
    try {
      // The call comes first, in the press itself: the host reads the user action that made it at the call, and nothing is awaited before it.
      const answer = host.forward(requestOf({ name, resourceKey, resourceData }, target, port));
      setForwarding({ kind: 'running', port });
      await answer;
      // The host has started the forward and shows its Ports tool: what is left to say is nothing.
      setForwarding(IDLE);
    } catch (error: unknown) {
      setForwarding({ kind: 'refused', port, words: wordsOf(error) });
    }
  }

  const unavailable = forwarding.kind === 'running' ? `Waiting for the host to forward port ${String(forwarding.port)}` : false;
  const forwardable = ports === undefined || record === undefined ? undefined : { ports, record };
  const entries: readonly PageHeaderMenuItem[] =
    forwardable === undefined
      ? []
      : entriesOf(declared, grouped, unavailable, (port) => {
        void start(forwardable.ports, forwardable.record, port);
      });
  const port = (container: string, number: number): PaneAction | undefined => {
    const found = declared.find((candidate) => candidate.container === container && candidate.port === number);
    return forwardable === undefined || found === undefined
      ? undefined
      : {
        onSelect: () => {
          void start(forwardable.ports, forwardable.record, found);
        },
        ...(unavailable === false ? {} : { disabledReason: unavailable }),
      };
  };

  if (forwarding.kind === 'idle') {
    return { entries, port };
  }

  const title = `Forward port ${String(forwarding.port)} of ${name}`;
  const operation: PageOperation =
    forwarding.kind === 'running'
      ? { title, state: 'running', text: `Forwarding port ${String(forwarding.port)} of ${name}`, progress: 'indeterminate' }
      : {
        title,
        state: 'failed',
        text: `Port ${String(forwarding.port)} could not be forwarded. ${forwarding.words}`,
        onDismiss: () => {
          setForwarding(IDLE);
        },
      };
  return { entries, operation, port };
}
