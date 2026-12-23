import { describe, expect, it } from 'vitest';

import { hostRecord } from '../kinds/testing';
import { podSpecOf } from '../podspec/object';

import { labelOf, servicePorts, tcpPortsOf } from './ports';

// The ports a resource has that the host can forward: what a Pod or a workload's Pod template declares in its regular containers (MOCK k8s-forwards.js:27-36 `declaredPorts` reads `spec.containers[].ports[]` and :217 keeps the TCP ones), and what a
// Service serves. The host forwards TCP only.

const service = (spec: Record<string, unknown>) => hostRecord({ metadata: { name: 'cart-api', namespace: 'checkout' }, spec }, undefined, 'k8s:/services');

describe('tcpPortsOf: what a Pod spec declares that the host can forward', () => {
  it('lists the TCP ports of the regular containers in the spec\'s order, and a port with no protocol is TCP, as the API defaults it', () => {
    const spec = podSpecOf({
      containers: [
        { name: 'app', ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9090 }] },
        { name: 'sidecar', ports: [{ name: 'metrics', containerPort: 9102, protocol: 'TCP' }] },
      ],
    });
    expect(tcpPortsOf(spec)).toEqual([
      { container: 'app', port: 8080, name: 'http' },
      { container: 'app', port: 9090, name: undefined },
      { container: 'sidecar', port: 9102, name: 'metrics' },
    ]);
  });

  it('leaves out UDP and SCTP ports, the ports of init and debug containers, and a port that has no number', () => {
    const spec = podSpecOf({
      containers: [{ name: 'app', ports: [{ name: 'dns', containerPort: 5353, protocol: 'UDP' }, { name: 'sig', containerPort: 9999, protocol: 'SCTP' }, { name: 'nameless' }] }],
      initContainers: [{ name: 'init', ports: [{ containerPort: 1111 }] }],
      ephemeralContainers: [{ name: 'debug', ports: [{ containerPort: 2222 }] }],
    });
    expect(tcpPortsOf(spec)).toEqual([]);
  });

  it('lists nothing for a spec with no containers, or containers with no ports', () => {
    expect(tcpPortsOf(podSpecOf({}))).toEqual([]);
    expect(tcpPortsOf(podSpecOf({ containers: [{ name: 'app' }] }))).toEqual([]);
  });
});

describe('servicePorts: what a Service serves that the host can forward', () => {
  it('lists the TCP ports of the spec in its order, each by its port, the one its clients dial, and not by its targetPort', () => {
    const ports = servicePorts(service({ ports: [{ name: 'http', protocol: 'TCP', port: 80, targetPort: 8080 }, { name: 'metrics', port: 9102, targetPort: 9102 }] }));
    expect(ports).toEqual([{ port: 80, name: 'http' }, { port: 9102, name: 'metrics' }]);
    expect(ports.map(({ container }) => container)).toEqual([undefined, undefined]);
  });

  it('offers a port whose targetPort is the name of a container\'s port, by its port: the name is the Pods\' to resolve', () => {
    expect(servicePorts(service({ ports: [{ name: 'web', port: 80, targetPort: 'http-web' }, { port: 443 }] }))).toEqual([{ port: 80, name: 'web' }, { port: 443, name: undefined }]);
  });

  it('leaves out UDP and SCTP ports, and a port that has no number or whose number is not one', () => {
    expect(
      servicePorts(
        service({
          ports: [{ name: 'dns', protocol: 'UDP', port: 53 }, { name: 'sig', protocol: 'SCTP', port: 9999 }, { name: 'nameless' }, { name: 'text', port: '80' }, { name: 'half', port: 80.5 }, null, 'port', { port: 8443 }],
        }),
      ),
    ).toEqual([{ port: 8443, name: undefined }]);
  });

  it('lists nothing for a Service with no ports, or ports of another shape, and is never an error', () => {
    expect(servicePorts(service({}))).toEqual([]);
    expect(servicePorts(service({ ports: 'http' }))).toEqual([]);
    expect(servicePorts(hostRecord(null, undefined, 'k8s:/services'))).toEqual([]);
    expect(servicePorts(hostRecord('not an object', undefined, 'k8s:/services'))).toEqual([]);
  });
});

describe('labelOf: the label of one port in a menu', () => {
  it('says the number, and the name when the port has one: an entry acts when it is pressed, so it has no ellipsis', () => {
    expect(labelOf({ port: 80, name: 'http' })).toBe('Forward port 80 (http)');
    expect(labelOf({ port: 80, name: undefined })).toBe('Forward port 80');
    expect(labelOf({ port: 80, name: '' })).toBe('Forward port 80');
  });
});
