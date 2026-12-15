import { describe, expect, it } from 'vitest';

import type { OverviewList } from '../detail/overview';
import { rowOf, rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { ingressDefinition } from './definition';
import { backendText, ingressOverview, ingressRoutes, ingressTls } from './detail';

// The page of an Ingress, held to an object as a cluster serves it (the Ingress `web` of the kind cluster the page was read on): the rules as a table of what each host and path sends traffic to, the TLS sections, the class and the address. Every value is the
// object's own; no test here looks at another object.

const record = (object: unknown) => hostRecord(object, undefined, ingressDefinition.type);
const WEB = {
  apiVersion: 'networking.k8s.io/v1',
  kind: 'Ingress',
  metadata: { name: 'web', namespace: 'shop', creationTimestamp: '2026-12-14T19:50:00Z', annotations: { 'kubernetes.io/note': 'x' } },
  spec: {
    ingressClassName: 'nginx',
    defaultBackend: { service: { name: 'orphan', port: { number: 80 } } },
    tls: [{ hosts: ['web.example.test', 'www.example.test'], secretName: 'web-tls' }, { hosts: ['plain.example.test'] }, {}],
    rules: [
      {
        host: 'web.example.test',
        http: {
          paths: [
            { path: '/api', pathType: 'Prefix', backend: { service: { name: 'web', port: { number: 80 } } } },
            { path: '/', pathType: 'Prefix', backend: { service: { name: 'web', port: { name: 'http' } } } },
            { path: '/files', pathType: 'Exact', backend: { resource: { apiGroup: 'example.com', kind: 'StorageBucket', name: 'assets' } } },
          ],
        },
      },
      { http: { paths: [{ pathType: 'ImplementationSpecific', backend: { service: { name: 'any' } } }] } },
      { host: 'tcp.example.test' },
    ],
  },
  status: { loadBalancer: { ingress: [{ ip: '10.0.0.7' }, { hostname: 'lb.example.test' }] } },
};
const sections = (object: unknown) => ingressOverview(record(object)).sections ?? [];
const list = (object: unknown, id: string) => sections(object).find((section): section is OverviewList => section.kind === 'list' && section.id === id);

describe('the rules of an Ingress', () => {
  it('are one row for each path, in the order the object holds them, then the default backend', () => {
    expect(ingressRoutes(WEB.spec).map((route) => [route.host, route.path, route.pathType, backendText(route.backend), route.fallback])).toEqual([
      ['web.example.test', '/api', 'Prefix', 'web:80', false],
      ['web.example.test', '/', 'Prefix', 'web:http', false],
      ['web.example.test', '/files', 'Exact', 'StorageBucket assets', false],
      ['', '/', 'ImplementationSpecific', 'any', false],
      ['', '', undefined, 'orphan:80', true],
    ]);
  });

  it('draw a Service as a link to it in the Ingress\'s namespace, with the port the rule names, and a resource backend as words that go nowhere', () => {
    const rows = list(WEB, 'routes')?.rows ?? [];
    expect(rows.map((row) => [row.title, row.detail, row.meta])).toEqual([
      [{ kind: 'text', text: 'web.example.test/api', mono: true }, 'Prefix: the path and everything under it', { kind: 'ref', ref: { kind: 'Service', name: 'web', namespace: 'shop' }, text: 'web:80' }],
      [{ kind: 'text', text: 'web.example.test/', mono: true }, 'Prefix: the path and everything under it', { kind: 'ref', ref: { kind: 'Service', name: 'web', namespace: 'shop' }, text: 'web:http' }],
      [{ kind: 'text', text: 'web.example.test/files', mono: true }, 'Exact: this path only', { kind: 'text', text: 'StorageBucket assets' }],
      [{ kind: 'text', text: '*/', mono: true }, 'Implementation specific: the controller decides', { kind: 'ref', ref: { kind: 'Service', name: 'any', namespace: 'shop' }, text: 'any' }],
      [{ kind: 'text', text: 'Any other request' }, 'Default backend', { kind: 'ref', ref: { kind: 'Service', name: 'orphan', namespace: 'shop' }, text: 'orphan:80' }],
    ]);
    expect(list(WEB, 'routes')?.count).toBeUndefined();
  });

  it('are not drawn for an Ingress that has no path and no default backend: a rule with a host only routes nowhere', () => {
    expect(list({ metadata: { name: 'x', namespace: 'shop' }, spec: { rules: [{ host: 'a.example.test' }] } }, 'routes')).toBeUndefined();
  });

  it('read a backend only when it has the shape the API gives it', () => {
    const odd = { rules: [{ http: { paths: [{ path: '/a', backend: {} }, { path: '/b', backend: { service: { port: { number: 80 } } } }, { path: '/c', backend: { service: { name: 'ok', port: { number: '80' } } } }, 'nope'] } }, 4, null] };
    expect(ingressRoutes(odd).map((route) => backendText(route.backend))).toEqual(['ok']);
  });
});

describe('the TLS sections of an Ingress', () => {
  it('are one row for each, a link to the Secret it names and the hosts it covers', () => {
    expect(ingressTls(WEB.spec)).toEqual([
      { hosts: ['web.example.test', 'www.example.test'], secretName: 'web-tls' },
      { hosts: ['plain.example.test'], secretName: undefined },
      { hosts: [], secretName: undefined },
    ]);
    expect(list(WEB, 'tls')?.rows).toEqual([
      { id: 'tls-0', title: { kind: 'ref', ref: { kind: 'Secret', name: 'web-tls', namespace: 'shop' }, text: 'web-tls' }, detail: 'web.example.test, www.example.test' },
      { id: 'tls-1', title: { kind: 'text', text: 'Controller default certificate' }, detail: 'plain.example.test' },
      { id: 'tls-2', title: { kind: 'text', text: 'Controller default certificate' }, detail: 'Every host the Ingress serves' },
    ]);
  });

  it('are not drawn for an Ingress with none', () => {
    expect(list({ metadata: { name: 'x', namespace: 'shop' }, spec: {} }, 'tls')).toBeUndefined();
  });
});

describe('the Details of an Ingress', () => {
  it('say the class as a link and the addresses the controller gave', () => {
    const overview = ingressOverview(record(WEB));
    expect(overview.details.find((fact) => fact.id === 'class')?.value).toEqual({ kind: 'ref', ref: { kind: 'IngressClass', name: 'nginx' }, text: 'nginx' });
    expect(rowOf(overview, 'Address')).toBe('10.0.0.7, lb.example.test');
    expect(overview.state).toBeUndefined();
  });

  it('say that no address was given yet, as words and not as a missing row', () => {
    const bare = { metadata: { name: 'x', namespace: 'shop' }, spec: { rules: [] } };
    expect(rowsOf(ingressOverview(record(bare)))).toEqual([['Address', 'Not assigned yet']]);
  });

  it('say the class an older Ingress names by the annotation the API deprecated, and say where it came from', () => {
    const old = { metadata: { name: 'x', namespace: 'shop', annotations: { 'kubernetes.io/ingress.class': 'traefik' } }, spec: {} };
    const fact = ingressOverview(record(old)).details.find((candidate) => candidate.id === 'class');
    expect(fact?.value).toMatchObject({ kind: 'text', text: 'traefik', tip: expect.stringContaining('deprecated') });
  });
});
