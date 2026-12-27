import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { UsedByOf } from '../../related/plan';
import { column, typeOf, GENERIC_TILE, type KindDefinition, type KindRow } from '../definition';
import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { cellFact, facts, overviewModel, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { managedByFact, ownerFact } from '../detail/provenance';
import { ageCell, refCell, statusCell, textCell } from '../display';
import { timeOf } from '../fields';
import { count, flag, member, metadataOf, objects, text } from '../object';
import { resourceFilters } from '../resourceFilters';
import { identityOf, rowModel } from '../rows';
import { statusOf, type KindStatus } from '../status';

import { useCertificateIssuance } from './issuance';

// cert-manager's Certificate, with the plugin's own list and page: what it is issued into and by whom, the names it is for, how long it is valid and when it is renewed. The list
// puts the certificate that ends soonest first.

export type CertificateRow = KindRow & {
  readonly status: KindStatus | undefined;
  /** `status.notAfter`: undefined until a certificate was issued. */
  readonly expiresAt: number | undefined;
  readonly secretName: string | undefined;
  /** `Issuer/name` or `ClusterIssuer/name`. */
  readonly issuer: string | undefined;
};

/** Who signs a certificate (`spec.issuerRef`): the kind is `Issuer` and the group cert-manager's where the reference says neither. */
export function issuerOf(spec: unknown): { readonly group: string; readonly kind: string; readonly name: string } | undefined {
  const issuer = member(spec, 'issuerRef');
  const name = text(member(issuer, 'name'));
  return name === undefined || name === '' ? undefined : { group: text(member(issuer, 'group')) || 'cert-manager.io', kind: text(member(issuer, 'kind')) || 'Issuer', name };
}

/** Where a certificate stands by what it reports: its Ready condition, and that it is being issued while it is not ready. Nothing for one that reports no Ready condition. */
export function certificateState(body: unknown): string | undefined {
  const conditions = objects(member(member(body, 'status'), 'conditions')) ?? [];
  const status = (type: string) => text(conditions.find((condition) => condition.type === type)?.status);
  switch (status('Ready')) {
    case 'True':
      return 'Ready';
    case 'False':
      return status('Issuing') === 'True' ? 'Issuing' : 'NotReady';
    case 'Unknown':
      return 'Unknown';
    default:
      return status('Issuing') === 'True' ? 'Issuing' : undefined;
  }
}

/** When the certificate that was issued ends (`status.notAfter`). */
export const expiryOf = (body: unknown): number | undefined => timeOf(text(member(member(body, 'status'), 'notAfter')));

const model = rowModel(
  (host: HostRecord): CertificateRow => {
    const { body } = host.record;
    const spec = member(body, 'spec');
    const issuer = issuerOf(spec);
    const reported = statusOf(certificateState(body));
    const expiresAt = expiryOf(body);
    return {
      ...identityOf(host, { metadata: metadataOf(member(body, 'metadata')) }, false),
      // Read when it is drawn: a certificate that has ended is not ready, whatever it last reported, and nothing changes the object when nothing is there to renew it.
      get status() {
        return expiresAt !== undefined && expiresAt < Date.now() ? statusOf('Expired') : reported;
      },
      expiresAt,
      secretName: text(member(spec, 'secretName')),
      issuer: issuer === undefined ? undefined : `${issuer.kind}/${issuer.name}`,
    };
  },
  (row) => [row.name, row.namespace, row.status?.word, row.secretName, row.issuer],
  true,
);

const identity = { group: 'cert-manager.io', version: 'v1', resource: 'certificates' } as const;

/** The Secret the certificate is issued into (`spec.secretName`): what uses a certificate is what names that Secret. */
export function certificateSecretOf(host: HostRecord): UsedByOf | undefined {
  const name = text(member(member(host.record.body, 'spec'), 'secretName'));
  const namespace = host.record.reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value;
  return name === undefined || name === '' || namespace === undefined ? undefined : { type: 'k8s:/secrets', name, namespace, subject: `Secret ${namespace}/${name}` };
}

const overview = overviewModel((host, resolve): KindOverview => {
  const row = model.row(host);
  const { body } = host.record;
  const spec = member(body, 'spec');
  const status = member(body, 'status');
  const meta = detailMeta(member(body, 'metadata'));
  const moment = (id: string, label: string, at: number | undefined) => (at === undefined ? undefined : cellFact(id, label, { kind: 'time', at }));
  const names = (id: string, label: string, field: string) => {
    const value = member(spec, field);
    return tagsFact(id, label, Array.isArray(value) ? value.flatMap((key) => (typeof key === 'string' ? [{ key }] : [])) : [], { wide: true });
  };
  const revision = count(member(status, 'revision'));
  return {
    get state() {
      return row.status;
    },
    createdAt: row.createdAt,
    details: facts(
      textFact('commonName', 'Common name', text(member(spec, 'commonName')), { wide: true }),
      names('dnsNames', 'DNS names', 'dnsNames'),
      names('ipAddresses', 'IP addresses', 'ipAddresses'),
      names('uris', 'URIs', 'uris'),
      names('emailAddresses', 'Email addresses', 'emailAddresses'),
      moment('notBefore', 'Valid from', timeOf(text(member(status, 'notBefore')))),
      moment('notAfter', 'Valid to', row.expiresAt),
      moment('renewalTime', 'Renews', timeOf(text(member(status, 'renewalTime')))),
      textFact('revision', 'Revision', revision === undefined ? undefined : String(revision)),
      textFact('isCA', 'Certificate authority', flag(member(spec, 'isCA')) === true ? 'Yes' : undefined),
      managedByFact(meta),
      ownerFact(meta, resolve),
    ),
    conditions: conditionRows(conditionInputs(objects(member(status, 'conditions')))),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});

/** cert-manager's: listed where the custom resources of its group are, and in no group of the plugin's own. */
export const certificateDefinition: KindDefinition<CertificateRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Certificate',
  shortNames: ['cert', 'certs'],
  namespaced: true,
  nouns: { one: 'Certificate', other: 'Certificates' },
  page: identity.resource,
  tile: GENERIC_TILE,
  model,
  reads: [
    '/spec/secretName',
    '/spec/issuerRef/name',
    '/spec/issuerRef/kind',
    '/spec/issuerRef/group',
    '/status/notAfter',
    '/status/conditions/*/type',
    '/status/conditions/*/status',
  ],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('status', 'Status', 'fixed', 96, 'left', 'text'),
    column('expires', 'Expires', 'fixed', 150, 'left', 'time'),
    column('secret', 'Secret', 'flex', 160, 'left', 'text'),
    column('issuer', 'Issuer', 'flex', 160, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'expires', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(model.record, []),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'status', sortValue: (row) => row.status?.word, display: (row) => statusCell(row.status, 'The Certificate has no status yet.') },
    { id: 'expires', sortValue: (row) => row.expiresAt, display: (row) => (row.expiresAt === undefined ? { kind: 'none', reason: 'No certificate has been issued.' } : { kind: 'time', at: row.expiresAt }) },
    {
      id: 'secret',
      sortValue: (row) => row.secretName,
      display: (row, resolve) => refCell(row.secretName === undefined ? undefined : { kind: 'Secret', name: row.secretName, namespace: row.namespace }, row.secretName, 'The Certificate names no Secret.', resolve),
    },
    { id: 'issuer', sortValue: (row) => row.issuer, display: (row) => textCell(row.issuer, 'The Certificate names no issuer.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: (row) => ageCell(row.createdAt, 'The Certificate has no creation time.') },
  ],
  detail: {
    page: 'certificate',
    identity: ['namespace', 'name'],
    overview,
    hostDelete: true,
    usedBy: { of: certificateSecretOf, byKind: () => true },
    useSections: useCertificateIssuance,
  },
};
