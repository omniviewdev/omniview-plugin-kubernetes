import type { ContainerPort, ContainerSpec, PodSpecDetail, Probe, ProbeAction } from './object';

// The ports a container declares, with what a person asks of each: which probes check it (by its number or by its name), whether another container of the Pod declares the same one, whether it is open on the node, and whether it can be
// forwarded. The containers of a Pod share one network, so two of them cannot hold the same port.

export type PortProbe = 'startup' | 'liveness' | 'readiness';

export type PortRow = {
  /** The protocol and the number: unique in a container. */
  readonly key: string;
  readonly number: number;
  readonly protocol: string;
  readonly name: string | undefined;
  /** The port on the node it is open on, when it names one. */
  readonly hostPort: number | undefined;
  readonly hostIP: string | undefined;
  /** The probes that check it, in the order the container starts them. */
  readonly probes: readonly PortProbe[];
  /** Another container of the Pod declares the same number and the same protocol. */
  readonly duplicate: boolean;
  /** The host forwards TCP. */
  readonly forwardable: boolean;
};

const PROBES: ReadonlyArray<readonly [PortProbe, (container: ContainerSpec) => Probe | undefined]> = [
  ['startup', (container) => container.startupProbe],
  ['liveness', (container) => container.livenessProbe],
  ['readiness', (container) => container.readinessProbe],
];

/** Whether the action checks this port: it names its number, or its name, or asks it by a gRPC check. A check of another host is of another Pod's port. */
function checks(action: ProbeAction | undefined, port: ContainerPort): boolean {
  if (action === undefined) {
    return false;
  }

  if (action.kind === 'grpc') {
    return action.port === port.containerPort;
  }

  if (action.kind !== 'httpGet' && action.kind !== 'tcpSocket') {
    return false;
  }

  // A host that is named is another Pod's address, so the port it asks is not this container's; none, or an empty one, is the Pod's own.
  if (action.host !== undefined && action.host !== '') {
    return false;
  }

  return action.port === port.containerPort || (typeof action.port === 'string' && action.port === port.name);
}

const keyOf = (port: ContainerPort): string => `${port.protocol ?? 'TCP'}:${String(port.containerPort)}`;

/** The ports of a container in the order of the spec. A port with no number is not one. */
export function portsOf(container: ContainerSpec, spec: PodSpecDetail): readonly PortRow[] {
  const others = [...(spec.initContainers ?? []), ...(spec.containers ?? []), ...(spec.ephemeralContainers ?? [])].filter((candidate) => candidate !== container);
  const taken = new Set(others.flatMap((other) => other.ports.filter((port) => port.containerPort !== undefined).map(keyOf)));
  return container.ports.flatMap((port): PortRow[] => {
    if (port.containerPort === undefined) {
      return [];
    }

    const protocol = port.protocol ?? 'TCP';
    return [
      {
        key: keyOf(port),
        number: port.containerPort,
        protocol,
        name: port.name,
        hostPort: port.hostPort !== undefined && port.hostPort > 0 ? port.hostPort : undefined,
        hostIP: port.hostIP,
        probes: PROBES.flatMap(([kind, probe]) => (checks(probe(container)?.action, port) ? [kind] : [])),
        duplicate: taken.has(keyOf(port)),
        forwardable: protocol === 'TCP',
      },
    ];
  });
}
