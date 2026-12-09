import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import type { PodSpecDetail } from '../podspec/object';

import { membersOf, specOf } from './body';

// The ports a resource has that the host can forward (PF3): the TCP ports a Pod or a workload's Pod template declares in its regular containers, and the TCP ports a Service serves. The host forwards TCP (the mock says "Only TCP ports can be
// forwarded."), so UDP and SCTP ports are left out of every list here, and a port with no protocol is TCP, as the API defaults it.

/** A port the host can forward: its number, its name when it has one and, for a port a Pod or a template declares, the container that declares it. A Service's ports are of none. */
export type ForwardPort = {
  readonly container?: string | undefined;
  readonly port: number;
  /** The port's name, when it has one. */
  readonly name: string | undefined;
};

/** A port a Pod or a Pod template declares and the host can forward: a TCP port of a regular container, as the spec words it. */
export type DeclaredPort = ForwardPort & { readonly container: string };

/**
 * The TCP ports the regular containers of a Pod spec declare, in the spec's order: the spec of a Pod, and the spec of the template a workload makes its Pods from. A port with no protocol is TCP, as the API defaults it. UDP and SCTP ports are
 * left out (the host forwards TCP: the mock says "Only TCP ports can be forwarded."), and so are the ports of init and debug containers, which the mock does not offer, and a port with no number.
 */
export function tcpPortsOf(spec: PodSpecDetail): readonly DeclaredPort[] {
  return (spec.containers ?? []).flatMap(({ name: container, ports }) =>
    ports.flatMap(({ name, containerPort, protocol }) => (containerPort === undefined || (protocol !== undefined && protocol !== 'TCP') ? [] : [{ container, port: containerPort, name }])),
  );
}

/**
 * The TCP ports a Service serves, in the spec's order, each by its `port`: the one its clients dial, and not its `targetPort`, which is a port of the Pods that the forwarder maps it to (as `kubectl port-forward service/...` does, by number
 * or by the name a container's port has). A port with no number is left out, and so is one that is not TCP.
 */
export function servicePorts(host: HostRecord): readonly ForwardPort[] {
  const { ports } = specOf(host);
  return (ports?.kind === 'list' ? ports.value : []).flatMap((entry) => {
    const { port, name, protocol } = membersOf(entry);
    const number = port?.kind === 'int64' || port?.kind === 'uint64' ? Number(port.value) : NaN;
    if (!Number.isSafeInteger(number) || (protocol?.kind === 'string' && protocol.value !== 'TCP')) {
      return [];
    }

    return [{ port: number, name: name?.kind === 'string' ? name.value : undefined }];
  });
}

/** The label of one port: its number, and its name when it has one. An entry acts when it is pressed, so it has no ellipsis. */
export function labelOf({ port, name }: ForwardPort): string {
  return `Forward port ${String(port)}${name === undefined || name === '' ? '' : ` (${name})`}`;
}
