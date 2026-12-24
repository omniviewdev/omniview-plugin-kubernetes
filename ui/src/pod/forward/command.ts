import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { tcpPortsOf, type DeclaredPort } from '../../forward/ports';
import { useForward, type ForwardCommand } from '../../forward/useForward';
import { podDefinition } from '../../kinds/pods/definition';
import type { PodDetail } from '../data/object';

// A running Pod offers its regular containers' declared TCP ports. One port gets a flat entry; several get a submenu.
// The request uses the Pod reference alone. No choices appear without a running Pod, a TCP port or a host forwarder.

/**
 * The TCP ports the regular containers of a Pod declare, in the spec's order (`tcpPortsOf`, which the workloads' Pod templates are read with too): a port with no protocol is TCP, and UDP and SCTP ports, the ports of init and debug containers
 * and a port with no number are left out.
 */
export function declaredTcpPorts({ spec }: PodDetail): readonly DeclaredPort[] {
  return tcpPortsOf(spec);
}

export type PodForwardInputs = {
  readonly plugin: string;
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
export function usePodForward({ plugin, panel, record, pod, name }: PodForwardInputs): PodForwardCommand {
  const declared = pod === undefined || pod.status.phase !== 'Running' ? NO_PORTS : declaredTcpPorts(pod);
  return useForward({ plugin, panel, record, name, resourceKey: podDefinition.type, declared, grouped: (pod?.spec.containers?.length ?? 0) > 1 });
}
