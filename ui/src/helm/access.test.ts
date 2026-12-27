import { describe, expect, it } from 'vitest';

import { addressesOf } from './access';
import { liveOf } from './live';
import { known, valueOf } from './views/facts';

const listed = (...items: readonly object[]) => known({ items, more: 0 });
const service = (more: object = {}) => ({ name: 'web', namespace: 'shop', manifest: true, type: 'ClusterIP', selects: true, points: [], ports: [{ port: 80, protocol: 'TCP', name: 'http' }], endpoints: known({ ready: 2, notReady: 0, pods: [] }), ...more });
const ingress = (rules: readonly object[], more: object = {}) => ({ name: 'front', namespace: 'shop', manifest: true, hosts: [], services: ['web'], points: [], addresses: 0, moreRules: 0, rules, ...more });
const rule = (more: object = {}) => ({ host: 'shop.example', paths: 1, service: 'web', port: 80, secure: false, there: true, ...more });
const object = (kind: string, name: string, owner = 'release') => ({ id: `${kind}//${name}`, kind, name, namespace: 'shop', state: 'observed', owner });
const access = (more: object) => liveOf({ revision: 1, at: '2026-12-23T19:10:00.000Z', objects: [object('Service', 'web'), object('Ingress', 'front')], health: known({}), services: listed(), ingresses: listed(), budgets: listed(), autoscalers: listed(), ...more }, { namespace: 'shop', name: 'shop' }, false)!.access;
const ways = (more: object) => valueOf(access(more))!.ways;

describe('the addresses of a release', () => {
  it('begin with the hosts, then the load balancers, then what is inside the cluster', () => {
    const all = ways({ services: listed(service({ type: 'LoadBalancer', points: [{ ip: '203.0.113.7' }] })), ingresses: listed(ingress([rule()])) });
    expect(all.map(way => [way.address, way.to, way.copies])).toEqual([
      ['shop.example', 'web:80', undefined], ['203.0.113.7:80', 'web:80', '203.0.113.7:80'], ['web:80 http', 'LoadBalancer', 'web.shop.svc:80'],
    ]);
  });

  it('say how many paths an Ingress has, and which one to read for them', () => {
    expect(ways({ services: listed(service()), ingresses: listed(ingress([rule({ secure: true, paths: 2 }), rule({ index: 1, secure: true }), rule({ port: 'http' })])) }).slice(0, 2)).toMatchObject([
      { address: 'shop.example', secure: true, paths: 3, entry: { namespace: 'shop', name: 'front', at: { host: 'shop.example', service: 'web', port: '80' }, base: 'https://shop.example' } },
      // No certificate in the Ingress does not mean that there is none before it.
      { address: 'shop.example', secure: false, paths: undefined, entry: { at: { port: 'http' }, base: 'shop.example' } },
    ]);
  });

  it('make an address of each path once, and tell a pattern from one', () => {
    expect(addressesOf('https://shop.example', ['/', '/cart', '/cart', '/api(/|$)(.*)'])).toEqual([
      { address: 'https://shop.example', whole: true }, { address: 'https://shop.example/cart', whole: true }, { address: 'https://shop.example/api(/|$)(.*)', whole: false },
    ]);
  });

  it.each([['a host for many names', { host: '*.shop.example' }], ['no host and no address', { host: undefined }]])('offer no copy of %s', (_, more) => {
    expect(ways({ ingresses: listed(ingress([rule(more)])) })[0]!.entry).toBeUndefined();
  });

  it('take the address of an Ingress that names no host, and write an IPv6 address as one', () => {
    expect(ways({ ingresses: listed(ingress([rule({ host: undefined })], { points: [{ ip: '2001:db8::1' }] })) })[0]).toMatchObject({ address: '[2001:db8::1]', entry: { at: { host: '' }, base: '[2001:db8::1]' } });
  });

  it('leave out where the Ingress and the Service of somebody else lead besides', () => {
    const other = ingress([rule(), rule({ host: 'other.example', service: 'other' })], { name: 'gate', manifest: false });
    expect(ways({ services: listed(service(), service({ name: 'other', manifest: false })), ingresses: listed(other) }).map(way => way.address)).toEqual(['shop.example', 'web:80 http']);
  });

  it('are none of a Service that the manifest names and another release has', () => {
    const objects = [object('Service', 'web', 'other'), object('Ingress', 'front', 'unmarked')];
    expect(ways({ objects, services: listed(service()), ingresses: listed(ingress([rule()])) })).toEqual([]);
  });

  it('say what stands behind them, and nothing where nobody knows', () => {
    const state = (endpoints: object) => ways({ services: listed(service({ endpoints })) })[0]!;
    expect(state(known({ ready: 1, notReady: 1 })).state).toEqual({ role: 'attention', label: '1/2' });
    expect(state(known({ ready: 0, notReady: 0 })).state?.label).toBe('No Pods');
    expect(state({ state: 'denied', needs: 'list endpointslices in shop' })).toMatchObject({ unread: expect.stringContaining('list endpointslices in shop') as string });
    expect(ways({ ingresses: listed(ingress([rule({ there: false })])) })[0]!.state?.label).toBe('No Service');
  });

  it('are not well where the Service lacks the port of the Ingress, or its Pods the port of the Service', () => {
    const labels = (lacks: readonly object[], more: object = {}) => ways({ services: listed(service({ ports: [{ port: 80, protocol: 'TCP', name: 'http' }, { port: 9090, protocol: 'TCP', name: 'metrics' }], noPort: lacks })), ingresses: listed(ingress([rule({ port: 'http', ...more })])) }).map(({ state }) => [state?.role, state?.label]);
    expect(labels([{ port: 'web', at: 0, pods: 2, of: 2, names: [] }])).toEqual([['error', 'No port'], ['error', 'No port'], ['healthy', '2/2']]);
    expect(labels([{ port: 'web', at: 0, pods: 1, of: 2, names: [] }])).toEqual([['attention', '1/2'], ['attention', '1/2'], ['healthy', '2/2']]);
    expect(labels([], { port: 8080, noPort: true })).toEqual([['error', 'No port'], ['healthy', '2/2'], ['healthy', '2/2']]);
    const row = (ready: number, notReady: number, lacks: object) => ways({ services: listed(service({ endpoints: known({ ready, notReady }), noPort: [{ port: 'web', at: 0, names: [], ...lacks }] })) })[0]!.state;
    expect(row(0, 3, { pods: 1, of: 3 })).toEqual({ role: 'error', label: '0/3' });
    expect(row(2, 1, { pods: 1, of: 2 })).toEqual({ role: 'attention', label: '1/3' });
    const dns = service({ ports: [{ port: 53, protocol: 'UDP', name: 'dns' }, { port: 53, protocol: 'TCP', name: 'dns-tcp' }], noPort: [{ port: 'dns', at: 0, pods: 2, of: 2, names: [] }] });
    expect(ways({ services: listed(dns), ingresses: listed(ingress([rule({ port: 53 })])) }).map(({ state }) => state?.label)).toEqual(['2/2', 'No port', '2/2']);
  });

  it('say why nobody looked behind a Service', () => {
    const unread = (there: unknown) => ways({ ingresses: listed(ingress([rule({ there })])) })[0]!.unread;
    expect([unread(true), unread(undefined)]).toEqual(['Not a Service of this release', 'Not read']);
  });

  it('offer a forward of a TCP port that leads to Pods, and of no other', () => {
    const forwards = (more: object) => ways({ services: listed(service(more)) }).map(way => way.forward);
    expect(forwards({})).toEqual([{ namespace: 'shop', name: 'web', port: 80 }]);
    expect(forwards({ selects: false })).toEqual([undefined]);
    expect(forwards({ ports: [{ port: 53, protocol: 'UDP' }] })).toEqual([undefined]);
    expect(forwards({ type: 'ExternalName' })).toEqual([]);
  });

  it('keep what was read beside what was refused, and count what is not listed', () => {
    const refused = { state: 'denied', needs: 'list ingresses in shop' };
    expect(valueOf(access({ services: listed(service()), ingresses: refused }))).toMatchObject({ ways: [{ address: 'web:80 http' }], gap: refused });
    expect(access({ ingresses: refused })).toEqual(refused);
    const some = { state: 'known', value: { items: [service()], more: 0 }, gaps: [{ namespace: 'edge', state: 'denied', needs: 'list services in edge' }] };
    expect(valueOf(access({ services: some }))).toMatchObject({ ways: [{ address: 'web:80 http' }], gap: { needs: 'list services in edge' } });
    expect(valueOf(access({ ingresses: listed(ingress([rule()], { moreRules: 7 })) }))!.more).toBe(7);
  });
});
