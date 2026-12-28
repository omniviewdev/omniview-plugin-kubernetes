import { describe, expect, it } from 'vitest';

import { podSpecOf } from './object';
import { portsOf } from './ports';
import { containerNamed, labPod } from './testing';

// The ports a container declares, with what a person asks of each: which probes check it (by its number or by its name), whether another container of the Pod declares the same one, whether it is open on the node, and whether it can be
// forwarded. The Pod's containers share one network, so two of them cannot hold the same port.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const of = (container: Record<string, unknown>, others: ReadonlyArray<Record<string, unknown>> = []) => {
  const spec = podSpecOf({ containers: [{ name: 'c', ...container }, ...others.map((other, index) => ({ name: `other${String(index)}`, ...other }))] });
  return portsOf(containerNamed(spec, 'c'), spec);
};

describe('the ports of the lab\'s container', () => {
  const ports = portsOf(containerNamed(SHOWCASE, 'api'), SHOWCASE);

  it('are its declared ports in the order of the spec, each with its number, its protocol and its name', () => {
    expect(ports.map((port) => [port.number, port.protocol, port.name])).toEqual([[8080, 'TCP', 'http'], [9090, 'TCP', 'metrics']]);
  });

  it('have the probes that check them, by number or by name, in the order the container starts them: startup, liveness, readiness', () => {
    expect(ports[0]?.probes).toEqual(['startup', 'liveness', 'readiness']);
    expect(ports[1]?.probes).toEqual([]);
  });

  it('can be forwarded when they are TCP, and none is open on the node, nor shared with a container of the Pod', () => {
    expect(ports.every((port) => port.forwardable && port.hostPort === undefined && !port.duplicate)).toBe(true);
  });

  it('are none for a container that declares none', () => {
    expect(portsOf(containerNamed(SHOWCASE, 'worker'), SHOWCASE)).toEqual([]);
  });
});

describe('a port', () => {
  it('is TCP when its protocol is not said, as the platform has it', () => {
    expect(of({ ports: [{ containerPort: 80 }] })[0]).toMatchObject({ number: 80, protocol: 'TCP', name: undefined, forwardable: true });
  });

  it('cannot be forwarded when it is not TCP, and is the same port as another only when the protocol is the same too', () => {
    const [udp] = of({ ports: [{ containerPort: 53, protocol: 'UDP' }] }, [{ ports: [{ containerPort: 53, protocol: 'TCP' }] }]);
    expect(udp).toMatchObject({ protocol: 'UDP', forwardable: false, duplicate: false });
  });

  it('is marked when another container of the Pod declares the same number and the same protocol', () => {
    const [mine] = of({ ports: [{ containerPort: 8080 }] }, [{ ports: [{ containerPort: 8080 }] }]);
    expect(mine?.duplicate).toBe(true);
  });

  it('is open on the node when it names a host port, with the address it is open on', () => {
    expect(of({ ports: [{ containerPort: 53, protocol: 'UDP', hostPort: 5353, hostIP: '0.0.0.0' }] })[0]).toMatchObject({ hostPort: 5353, hostIP: '0.0.0.0' });
    expect(of({ ports: [{ containerPort: 53, hostPort: 0 }] })[0]?.hostPort).toBeUndefined();
  });

  it('is checked by a probe that names it by number, by name, or through a gRPC check, and not by a command', () => {
    const [port] = of({
      ports: [{ name: 'web', containerPort: 8080 }],
      livenessProbe: { exec: { command: ['true'] } },
      readinessProbe: { httpGet: { port: 'web' } },
      startupProbe: { tcpSocket: { port: 8080 } },
    });
    expect(port?.probes).toEqual(['startup', 'readiness']);
    expect(of({ ports: [{ containerPort: 9000 }], livenessProbe: { grpc: { port: 9000 } } })[0]?.probes).toEqual(['liveness']);
  });

  it('is left out when it has no number, which is not a port to draw', () => {
    expect(of({ ports: [{ name: 'broken' }, { containerPort: 81 }] }).map((port) => port.number)).toEqual([81]);
  });
});

describe('a port that a probe asks of another host', () => {
  it('is not checked by that probe: it is the port of another Pod, and not this container\'s', () => {
    const [port] = of({
      ports: [{ containerPort: 8080 }],
      startupProbe: { httpGet: { port: 8080 } },
      livenessProbe: { httpGet: { port: 8080, host: '10.0.0.7' } },
      readinessProbe: { tcpSocket: { port: 8080, host: 'db.internal' } },
    });
    expect(port?.probes).toEqual(['startup']);
  });

  it('is checked by a probe whose host is empty, which is the Pod\'s own address', () => {
    expect(of({ ports: [{ containerPort: 8080 }], livenessProbe: { httpGet: { port: 8080, host: '' } } })[0]?.probes).toEqual(['liveness']);
  });
});
