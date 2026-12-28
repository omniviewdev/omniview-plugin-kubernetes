import type { Cell } from '@omniviewdev/kit';
import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, type DetailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, refFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact, ownerFact } from '../detail/provenance';
import { firstOf } from '../detail/text';
import { refCell } from '../display';
import { count, isObject, objects, text, type Json } from '../object';

import { ingressRow } from './row';

// The page of one Ingress: its class (a link), its address, the rules as a table of what each host and path sends traffic to (the Service and port, a link to the Service), and the TLS sections (the Secret each names, a link to it). All of it is the object's
// own: nothing here looks at another object, and a name that no object has is a link the page of its kind answers as it answers any missing object. A cluster that has not said an address yet says so in words and never leaves the row out.

const NOTHING: Json = {};

/** Where a rule sends what it matches: a Service, by name and by the port it names (a number, or the name of a port of the Service), or an object that is not a Service (a bucket, a function), which the API calls a resource backend. */
export type IngressBackend =
  | { readonly kind: 'service'; readonly name: string; readonly port: string | undefined }
  | { readonly kind: 'resource'; readonly text: string };

/** One path of one rule, or the default backend (no host and no path). */
export type IngressRoute = {
  /** Empty for a rule that names no host (it matches every host) and for the default backend. */
  readonly host: string;
  /** Empty for the default backend. A path the object does not state is `/`. */
  readonly path: string;
  readonly pathType: string | undefined;
  readonly backend: IngressBackend;
  readonly fallback: boolean;
};

/** One entry of `spec.tls`: the hosts it covers and the Secret that holds its certificate. A section that names no Secret is served the controller's default certificate. */
export type IngressTls = { readonly hosts: readonly string[]; readonly secretName: string | undefined };

function backendOf(value: unknown): IngressBackend | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  if (isObject(value.service)) {
    const name = text(value.service.name);
    if (name === undefined || name === '') {
      return undefined;
    }

    const port = isObject(value.service.port) ? value.service.port : NOTHING;
    const number = count(port.number);
    return { kind: 'service', name, port: number === undefined ? text(port.name) : String(number) };
  }

  if (isObject(value.resource)) {
    const kind = text(value.resource.kind);
    const name = text(value.resource.name);
    return kind === undefined || name === undefined ? undefined : { kind: 'resource', text: `${kind} ${name}` };
  }

  return undefined;
}

/** The paths of the rules in the order the object holds them, then the default backend: the paths a controller matches, and what it sends the rest to. */
export function ingressRoutes(spec: unknown): readonly IngressRoute[] {
  const specification = isObject(spec) ? spec : NOTHING;
  const routes: IngressRoute[] = [];
  for (const rule of objects(specification.rules) ?? []) {
    const paths = isObject(rule.http) ? objects(rule.http.paths) ?? [] : [];
    for (const path of paths) {
      const backend = backendOf(path.backend);
      if (backend !== undefined) {
        routes.push({ host: text(rule.host) ?? '', path: text(path.path) ?? '/', pathType: text(path.pathType), backend, fallback: false });
      }
    }
  }

  const fallback = backendOf(specification.defaultBackend);
  return fallback === undefined ? routes : [...routes, { host: '', path: '', pathType: undefined, backend: fallback, fallback: true }];
}

export function ingressTls(spec: unknown): readonly IngressTls[] {
  const specification = isObject(spec) ? spec : NOTHING;
  return (objects(specification.tls) ?? []).map((entry) => ({
    hosts: Array.isArray(entry.hosts) ? entry.hosts.filter((host): host is string => typeof host === 'string' && host !== '') : [],
    secretName: text(entry.secretName) === '' ? undefined : text(entry.secretName),
  }));
}

/** The Service and its port, in the words of the host table: `api:80`, `web:http`. */
export const backendText = (backend: IngressBackend): string => (backend.kind === 'resource' ? backend.text : backend.port === undefined ? backend.name : `${backend.name}:${backend.port}`);

function backendValue(backend: IngressBackend, namespace: string | undefined, resolve: Resolve | undefined): Cell {
  return backend.kind === 'resource'
    ? { kind: 'text', text: backend.text }
    : refCell({ kind: 'Service', name: backend.name, ...(namespace === undefined ? {} : { namespace }) }, backendText(backend), 'No backend', resolve);
}

/** What a request for a host and a path is called: `shop.example.test/api`, `*` for any host. */
const requestText = (route: IngressRoute): string => `${route.host === '' ? '*' : route.host}${route.path}`;

const PATH_TYPES: Readonly<Record<string, string>> = {
  Prefix: 'Prefix: the path and everything under it',
  Exact: 'Exact: this path only',
  ImplementationSpecific: 'Implementation specific: the controller decides',
};

export const routeRows = (routes: readonly IngressRoute[], namespace: string | undefined, resolve?: Resolve): readonly DetailListRow[] =>
  routes.map((route, index) => ({
    id: `route-${index}`,
    title: route.fallback ? { kind: 'text', text: 'Any other request' } : { kind: 'text', text: requestText(route), mono: true },
    detail: route.fallback ? 'Default backend' : route.pathType === undefined ? undefined : PATH_TYPES[route.pathType] ?? route.pathType,
    meta: backendValue(route.backend, namespace, resolve),
  }));

export const tlsRows = (tls: readonly IngressTls[], namespace: string | undefined, resolve?: Resolve, certificate?: (secretName: string) => Cell | undefined): readonly DetailListRow[] =>
  tls.map((entry, index) => ({
    id: `tls-${index}`,
    title: entry.secretName === undefined
      ? { kind: 'text', text: 'Controller default certificate' }
      : refCell({ kind: 'Secret', name: entry.secretName, ...(namespace === undefined ? {} : { namespace }) }, entry.secretName, 'No Secret', resolve),
    detail: entry.hosts.length === 0 ? 'Every host the Ingress serves' : firstOf(entry.hosts, 8, 'hosts'),
    meta: entry.secretName === undefined ? undefined : certificate?.(entry.secretName),
  }));

/** The card of the TLS entries, on the page as it is read and again with what is said of each certificate (`./certificates.ts`). */
export const tlsSection = (rows: readonly DetailListRow[]) => listOf('tls', 'TLS', rows, { priority: 22 });

/** The class as the object says it: `spec.ingressClassName`, else the annotation that older Ingresses carry (`kubernetes.io/ingress.class`, deprecated in the API but still read by controllers). */
const LEGACY_CLASS = 'kubernetes.io/ingress.class';

function classFact(meta: DetailMeta, name: string | undefined, resolve: Resolve | undefined) {
  if (name !== undefined && name !== '') {
    return refFact('class', 'Class', { kind: 'IngressClass', name }, { text: name, resolve });
  }

  return textFact('class', 'Class', meta.annotations[LEGACY_CLASS], { tip: 'Deprecated annotation' });
}

export const ingressOverview = overviewModel((host, resolve): KindOverview => {
  const row = ingressRow(host);
  const body = host.record.body;
  const { metadata, spec } = isObject(body) ? body : NOTHING;
  const meta = detailMeta(metadata);
  const addresses = row.address ?? [];
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      classFact(meta, row.className, resolve),
      textFact('address', 'Address', addresses.length === 0 ? 'Not assigned yet' : addresses.join(', '), addresses.length === 0 ? {} : { mono: true }),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    sections: presentSections(
      listOf('routes', 'Rules', routeRows(ingressRoutes(spec), meta.namespace, resolve), { priority: 20 }),
      tlsSection(tlsRows(ingressTls(spec), meta.namespace, resolve)),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
