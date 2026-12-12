import type { PageHeaderMenuItem } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { PanelHostV1 } from '../contract/v1';
import type { KindActions, KindActionsInput, KindDefinition, KindPageActions, KindRow } from '../kinds/definition';

import { forwardBody, serviceSelects, specOf } from './body';
import { servicePorts, type ForwardPort } from './ports';
import { needsCurrent, NO_FORWARDING, useForward } from './useForward';

// The page of a Service: its Forward port, the header's primary `forward-port` command (the layout has it, `serviceCommands`), and what pressing it does is `kubectl port-forward service/...`: the host's workload forwarder finds the Pods the Service's
// selector selects, takes a running one and forwards the Service's port to the port of the Pod that its `targetPort` names (a number, or the name of a container's port). So the ports offered are the TCP ports of `spec.ports`, each by its `port`,
// the one the Service's clients dial. A Service of one port forwards it when pressed. A Service of several makes the command a menu button (the kit's `PageHeaderCommand.menu`) and the person chooses the port.
//
// What it cannot do it says why, as the command's reason, in the order the person can act on: the host has no forwarding of ports, the page has no current record of the Service, the Service is an ExternalName one or has no selector that finds Pods
// by labels (it is a name or an address the cluster resolves, or its endpoints are kept by hand: there is no Pod to forward to), and it serves no TCP port. There is no reason from the Pods the Service reaches: its status counts none, and a Service
// whose Pods do not run is refused by the host in its own words, which the page says in the header's operation slot.

/** What the hook reads of the Service's own definition: its key and its Kind. The definition is handed over as a function (`serviceActions`), read when the page asks for its commands, because the hook is wired inside the literal of that same definition, where it does not exist yet. */
export type ServiceKind = Pick<KindDefinition<KindRow>, 'type' | 'kind'>;

const NO_PORTS: readonly ForwardPort[] = [];

const none = (): void => undefined;

/** The reason a forward of the Service cannot start, or nothing when it can: the first of the reasons in the order the person can act on them. */
function whyNot(kind: string, panel: PanelHostV1 | undefined, record: HostRecord | undefined, declared: readonly ForwardPort[]): string | undefined {
  if (panel?.ports === undefined) {
    return NO_FORWARDING;
  }

  if (record === undefined) {
    return needsCurrent(kind);
  }

  const { type } = specOf(record);
  if (type?.kind === 'string' && type.value === 'ExternalName') {
    return `An ExternalName ${kind} has no pods to forward to.`;
  }

  if (!serviceSelects(record)) {
    return `This ${kind} has no selector labels to find its pods.`;
  }

  return declared.length === 0 ? `This ${kind} declares no TCP port to forward.` : undefined;
}

/**
 * The Forward port command of the header, from the entries the Service's ports make: unavailable with its reason, or for one port what pressing it does, or for several the ports to choose among, which the button opens as a menu (its own press
 * then does nothing: a host that predates the menu draws the plain button, and a press that chose a port for the person would be the wrong one more often than not). While the host starts a forward the entries say they wait for it: for one port the
 * command says it as its reason, and for several the ports say it in the menu.
 */
function commandOf(reason: string | undefined, entries: readonly PageHeaderMenuItem[]): KindActions[string] {
  if (reason !== undefined) {
    return { onSelect: none, disabledReason: reason };
  }

  const [entry] = entries;
  if (entry.items !== undefined) {
    return { onSelect: none, menu: entry.items };
  }

  return { onSelect: entry.onSelect, ...(typeof entry.disabled === 'string' ? { disabledReason: entry.disabled } : {}) };
}

function useServiceActions(kind: () => ServiceKind, { panel, record, name }: KindActionsInput): KindPageActions {
  const found = kind();
  const ports = record === undefined ? NO_PORTS : servicePorts(record);
  const reason = whyNot(found.kind, panel, record, ports);
  const forward = useForward({ panel, record, name, resourceKey: found.type, declared: reason === undefined ? ports : NO_PORTS, resourceData: forwardBody });
  return {
    actions: { 'forward-port': commandOf(reason, forward.entries) },
    ...(forward.operation === undefined ? {} : { operation: forward.operation }),
  };
}

/**
 * The hook of the commands that do something, for the page of a Service (`KindDetail.useActions`): Forward port. The Service says it with its own definition: `useActions: serviceActions(() => serviceDefinition)`.
 */
export function serviceActions(kind: () => ServiceKind): (input: KindActionsInput) => KindPageActions {
  // A hook, by its name, so that the page's hooks are the same for the life of the page and the rules of hooks hold for what it calls.
  return function useActions(input) {
    return useServiceActions(kind, input);
  };
}
