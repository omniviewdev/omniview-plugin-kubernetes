import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import type { PanelHostV1 } from '../../contract/v1';
import { tcpPortsOf, type DeclaredPort } from '../../forward/ports';
import { useForward, type ForwardCommand } from '../../forward/useForward';
import { podDefinition } from '../../kinds/pods/definition';
import type { PodDetail } from '../data/object';

// The Forward port entries of a Pod's header (PF3), which `../../forward/useForward.ts` makes for every kind: here is what is the Pod's. The mock puts `port-forward` in the menu of a Pod's header (MOCK k8s-resource.js:560, `LAYOUT.Pod`: menu
// ['port-forward', 'debug', 'events', 'copy'], labelled 'Forward port…' at :528) and lists the Pod's declared ports (k8s-forwards.js `declaredPorts`, :27-36: `spec.containers[].ports[]`, { name, containerPort, protocol }): the TCP ones
// (:217) of `spec.containers` only (:65 "Forwarding needs a port that a regular container declares."), and the Pod must be running (:52 "<name> isn't running."). A Pod that declares one such port has one entry for it, and a Pod that
// declares several has ONE entry, Forward port, that opens a submenu of them (in a group for each container, when the Pod has several). A Pod with no TCP port to forward, a Pod that is not running and a host that gave the page no
// `ctx.panel.ports` have no entry at all, and the menu keeps its unavailable `Forward port…` (`../overview/commands.ts`). The Pod's forwarder takes the Pod by the reference alone: the request carries no body (the host bounds it, and a Pod's can
// pass the bound).

/**
 * The TCP ports the regular containers of a Pod declare, in the spec's order (`tcpPortsOf`, which the workloads' Pod templates are read with too): a port with no protocol is TCP, and UDP and SCTP ports, the ports of init and debug containers
 * and a port with no number are left out.
 */
export function declaredTcpPorts({ spec }: PodDetail): readonly DeclaredPort[] {
  return tcpPortsOf(spec);
}

export type PodForwardInputs = {
  /** What the host gave the page to ask of the bottom panel; absent on a host that predates it, and its `ports` member is absent on a host that predates the forwarding of ports. */
  readonly panel: PanelHostV1 | undefined;
  /** The Pod's record as the host holds it, and the decoded Pod the page reads from it: both are absent while the Pod is read. The forwarder takes the Pod's name and namespace from the record's reference. */
  readonly record: HostRecord | undefined;
  readonly pod: PodDetail | undefined;
  /** The Pod's name, as its page was asked for. */
  readonly name: string;
};

/** What the page gives the header for forwarding a port: the menu's entries (none when no port can be forwarded, one flat entry for one port, ONE submenu entry for several) and the operation the header's slot shows (none at rest). */
export type PodForwardCommand = ForwardCommand;

const NO_PORTS: readonly DeclaredPort[] = [];

/**
 * The Forward port entries of one Pod's header and the state of the forward they start: the ports a running Pod declares, and the Pod's own key and reference for the host's Pod forwarder. A Pod of several containers says its container in a
 * flat entry and groups the ports of a submenu by container.
 */
export function usePodForward({ panel, record, pod, name }: PodForwardInputs): PodForwardCommand {
  const declared = pod === undefined || pod.status.phase !== 'Running' ? NO_PORTS : declaredTcpPorts(pod);
  return useForward({ panel, record, name, resourceKey: podDefinition.type, declared, grouped: (pod?.spec.containers?.length ?? 0) > 1 });
}
