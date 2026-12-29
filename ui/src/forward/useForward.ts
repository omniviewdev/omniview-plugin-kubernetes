import { useDraft } from '@omniviewdev/runtime/ui/v2';
import type { MenuItem, PageHeaderMenuItem, PageOperation } from '@omniviewdev/kit';
import type { PanelHostV1, PortForwardRequestV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v2';
import { createElement, useState, type ReactNode } from 'react';

import { focusPressed } from '../focusPressed';
import type { PaneAction } from '../podspec/tab/actions';

import { ForwardSheet } from './ForwardSheet';
import { localPortState } from './localPort';
import { labelOf, type ForwardPort } from './ports';

// The Forward port entries of a resource's page (PF3), for every kind that has ports to forward: a Pod, the workloads that make Pods and a Service. The mock puts `port-forward` in the menu of the page's header (MOCK k8s-resource.js:560, `LAYOUT.Pod`:
// menu ['port-forward', 'debug', 'events', 'copy'], labelled 'Forward port…' at :528) and opens a dialog from it (k8s-forwards.js:280-295). A resource that declares one TCP port has one entry for it, and a resource that declares several has ONE entry,
// Forward port, that opens a submenu of them (in a group for each container, when the resource has several). An entry, and the Forward button of a port in the Containers tab, opens the dialog for that port (`ForwardSheet.tsx`): the person types a local
// port or leaves it empty, and "Start forward" asks the host.
//
// The call to the host is made IN THE PRESS, before anything is awaited: the host starts a forward only from a user action (a click, a key press) and reads it at the call, and the action that made a press lasts a few seconds.
// The dialog holds what the host refused with. A person who closes it while the host still works is told in the header's operation slot (`DetailView.operation`, the kit's `PageOperation`): that it is forwarding, and then what the host refused with.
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

/** The forward the person asked for: the port of the resource, of the object they were shown, and what came of starting it. */
type Asked = {
  readonly port: ForwardPort;
  readonly incarnation: string | undefined;
  /** The dialog is on screen: a person who closed it while the host worked reads the header's operation slot. */
  readonly shown: boolean;
  /** Absent while the person chooses. */
  readonly state?: 'running' | 'refused';
  readonly words?: string;
  /** The host has no answer about the last try (the forward may be running), so the page does not say that it failed. */
  readonly untold?: boolean;
  readonly refusals: number;
};

export type ForwardInputs = {
  /** The plugin whose backend says what this computer can listen on. */
  readonly plugin: string;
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
  /** The dialog of the port that is being forwarded, for the page's layer. */
  readonly dialog?: ReactNode;
  /** The Forward button of one port of one container, as the Containers tab draws it beside the port: the entry of that port, which says what the entry says while the host works. None for a port the host cannot forward (not TCP, not of a regular container, not declared), for a resource the page offers none for, and where the host offers no forwarding. */
  readonly port: (container: string, port: number) => PaneAction | undefined;
};

/**
 * The overflow menu's entries for the ports a resource declares: none for none; for one port, one flat entry that says its container when the resource has several; for several, ONE submenu entry, Forward port, with an action for each port, in a
 * group named for its container when the resource has several (the labels then do not say it). `disabled` is the reason the ports cannot be pressed now, or `false`.
 */
function entriesOf(declared: readonly ForwardPort[], grouped: boolean, disabled: string | false, ask: (port: ForwardPort) => void): readonly PageHeaderMenuItem[] {
  const [only, ...more] = declared;
  if (only === undefined) {
    return [];
  }

  if (more.length === 0) {
    return [{ id: 'forward-port:0', label: `${labelOf(only)}${grouped && only.container !== undefined ? ` in ${only.container}` : ''}…`, onSelect: () => { ask(only); }, disabled }];
  }

  const actions = declared.map((port, index): MenuItem => ({ kind: 'action', id: `forward-port:${String(index)}`, label: `${labelOf(port)}…`, onSelect: () => { ask(port); }, disabled }));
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

const titleOf = ({ port }: Asked, name: string): string => `${labelOf(port)} of ${name}`;
/** The port that a draft is for, among all of the page: two containers can declare one number. */
const thingOf = (asked: Asked, name: string): string => (asked.port.container === undefined ? titleOf(asked, name) : `${titleOf(asked, name)} in ${asked.port.container}`);

// What the host's answer makes of the forward that was asked for. Apart from the hook's `try`, which the React Compiler leaves uncompiled with a conditional in it.
const started = (asked: Asked | undefined): Asked | undefined => asked && { ...asked, state: 'running' };

const refusedWith = (words: string, untold: boolean) => (asked: Asked | undefined): Asked | undefined => asked && { ...asked, state: 'refused', words, untold, refusals: asked.refusals + 1 };

/**
 * The request that asks the host to forward one port of the resource that `target` is the record of: the resource's id, its key and its reference, the port, and TCP (the host forwards no other), a body only when the resource's forwarder reads
 * one, and a local port only when the person typed one: the host takes a free one otherwise, and its Ports tool says which. It is made apart from the hook's press because the React Compiler leaves a hook that has a conditional inside a `try` as it is,
 * and this hook is compiled so that its entries are the same array while their inputs are the same.
 */
function requestOf({ name, resourceKey, resourceData }: Pick<ForwardInputs, 'name' | 'resourceKey' | 'resourceData'>, target: HostRecord, port: number, localPort: number | undefined): PortForwardRequestV1 {
  return {
    resourceId: name,
    resourceKey,
    reference: target.record.reference,
    ...(resourceData === undefined ? {} : { resourceData: resourceData(target) }),
    remotePort: port,
    ...(localPort === undefined ? {} : { localPort }),
    protocol: 'TCP',
  };
}

/** Why the dialog cannot start a forward any more: the page lost the object, or shows another one of the same name, or the object no longer offers the port. */
function whyBlocked(asked: Asked, record: HostRecord | undefined, declared: readonly ForwardPort[], name: string): string | undefined {
  if (record === undefined) {
    return `Reading ${name} again.`;
  }

  if (record.record.reference.incarnation !== asked.incarnation) {
    return `${name} was replaced. Close this and try again.`;
  }

  return declared.some(({ container, port }) => container === asked.port.container && port === asked.port.port) ? undefined : `${name} no longer offers port ${String(asked.port.port)}.`;
}

/**
 * The Forward port entries of one resource's page and the state of the forward they start. An entry asks the host, through the panel handle (`ctx.panel.ports.forward`), to forward one declared port of the resource: the resource is named by the
 * reference the host holds of it (the forwarders read its name and namespace from it, and the host takes the plugin, the connection and the route from the page), and by a body only for a forwarder that reads one (`resourceData`: the host bounds it, and
 * the record's own can pass the bound, so a page sends the part its forwarder reads). Only one forward is under way at a time: the entries cannot be pressed while the host works.
 */
export function useForward({ plugin, panel, record, name, resourceKey, declared, grouped = false, resourceData }: ForwardInputs): ForwardCommand {
  const [asked, setAsked] = useState<Asked>();
  const ports = panel?.ports;
  // The local port typed for the port that is asked for, kept until the forward starts or the person cancels.
  const [local, setLocal, forget] = useDraft('Port forward', '', { of: asked === undefined ? '' : thingOf(asked, name) });

  const ask = (port: ForwardPort) => {
    setAsked({ port, incarnation: record?.record.reference.incarnation, shown: true, refusals: 0 });
  };

  async function start(host: Ports, target: HostRecord, { port }: ForwardPort, localPort: number | undefined) {
    try {
      // The call comes first, in the press itself: the host reads the user action that made it at the call, and nothing is awaited before it.
      const answer = host.forward(requestOf({ name, resourceKey, resourceData }, target, port, localPort));
      setAsked(started);
      await answer;
      // The host has started the forward and shows its Ports tool: what is left to say is nothing.
      forget();
      setAsked(undefined);
    } catch (error: unknown) {
      // The host's code `UNKNOWN` is also that of an error it could read no code from, which is its cause. Without an answer the cause is none, or what `fetch` throws for a lost connection: a `TypeError` with no cause of its own, as the host tells it.
      const untold = error instanceof Error && error.name === 'PortForwardError' && 'code' in error && error.code === 'UNKNOWN' && (error.cause === undefined || (error.cause instanceof TypeError && !('cause' in error.cause)));
      setAsked(refusedWith(wordsOf(error), untold));
    }
  }

  const running = asked?.state === 'running';
  const unavailable = running ? `Waiting for the host to forward port ${String(asked.port.port)}` : false;
  const forwardable = ports === undefined || record === undefined ? undefined : { ports, record };
  const entries: readonly PageHeaderMenuItem[] = forwardable === undefined ? [] : entriesOf(declared, grouped, unavailable, ask);
  const port = (container: string, number: number): PaneAction | undefined => {
    const found = declared.find((candidate) => candidate.container === container && candidate.port === number);
    return forwardable === undefined || found === undefined
      ? undefined
      : {
        onSelect: () => {
          focusPressed();
          ask(found);
        },
        ...(unavailable === false ? {} : { disabledReason: unavailable }),
      };
  };

  if (asked === undefined) {
    return { entries, port };
  }

  const number = String(asked.port.port);
  const refused = asked.state !== 'refused' ? undefined : asked.untold ? asked.words : `Port ${number} could not be forwarded. ${asked.words ?? ''}`;
  if (asked.shown) {
    const blocked = running ? undefined : whyBlocked(asked, record, declared, name);
    const dialog = createElement(ForwardSheet, {
      title: titleOf(asked, name),
      local,
      onLocal: setLocal,
      meta: grouped ? asked.port.container : undefined,
      check: async (localPort: number, signal: AbortSignal) => (record === undefined ? undefined : localPortState(plugin, record, localPort, signal)),
      running,
      refused,
      refusals: asked.refusals,
      blocked,
      onStart: (localPort: number | undefined) => {
        if (forwardable !== undefined) {
          void start(forwardable.ports, forwardable.record, asked.port, localPort);
        }
      },
      onClose: () => {
        forget();
        // Read of the state as it is now: a person who closes a dialog whose forward is under way hears the rest in the header.
        setAsked((current) => (current?.state === 'running' ? { ...current, shown: false } : undefined));
      },
    });
    return { entries, port, dialog };
  }

  const title = `Forward port ${number} of ${name}`;
  const operation: PageOperation =
    refused === undefined
      ? { title, state: 'running', text: `Forwarding port ${number} of ${name}`, progress: 'indeterminate' }
      : {
        title,
        state: 'failed',
        text: refused,
        onDismiss: () => {
          setAsked(undefined);
        },
      };
  return { entries, operation, port };
}
