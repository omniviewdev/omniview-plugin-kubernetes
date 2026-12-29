import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { GENERIC_TILE, column, typeOf, type KindDefinition, type KindRow } from '../definition';
import { conditionRows } from '../detail/conditions';
import { labelModels, annotationModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { ageCell, statusCell, textCell } from '../display';
import { member, metadataOf, objects, text } from '../object';
import { resourceFilters } from '../resourceFilters';
import { identityOf, rowModel } from '../rows';
import { certificateRowMenu } from '../rowActions';
import { statusOf, type KindStatus } from '../status';

import { APPROVE, DENY, useCertificateDecision } from './approval';
import { useRequestFacts } from './facts';
import { requestState, type RequestKind } from './status';

// The two kinds of certificate request, each with the plugin's own list and page, where a pending one is approved or denied.

export type RequestRow = KindRow & {
  readonly status: KindStatus | undefined;
  /** The signer's name, or the issuer's. */
  readonly signer: string | undefined;
  /** Who asked for the certificate. */
  readonly requestor: string | undefined;
};

/** Who is asked to sign it. */
function signerOf(spec: unknown): string | undefined {
  const issuer = member(spec, 'issuerRef');
  const name = text(member(issuer, 'name'));
  return text(member(spec, 'signerName')) ?? (name === undefined ? undefined : `${text(member(issuer, 'kind')) ?? 'Issuer'}/${name}`);
}

function requestModel() {
  return rowModel(
    (host: HostRecord): RequestRow => {
      const { body } = host.record;
      const spec = member(body, 'spec');
      return { ...identityOf(host, { metadata: metadataOf(member(body, 'metadata')) }, false), status: statusOf(requestState(body)), signer: signerOf(spec), requestor: text(member(spec, 'username')) };
    },
    (row) => [row.name, row.namespace, row.status?.word, row.signer, row.requestor],
    true,
  );
}

function requestDefinition(kind: RequestKind, { group, version, resource }: { readonly group: string; readonly version: string; readonly resource: string }, signerLabel: 'Signer' | 'Issuer', shortNames: readonly string[]): KindDefinition<RequestRow> {
  const model = requestModel();
  const identity = { group, version, resource };
  const namespaced = kind === 'CertificateRequest';
  const overview = overviewModel((host): KindOverview => {
    const row = model.row(host);
    const { body } = host.record;
    const meta = detailMeta(member(body, 'metadata'));
    return {
      state: row.status,
      createdAt: row.createdAt,
      details: facts(
        textFact('signer', signerLabel, row.signer),
        textFact('requestor', 'Requested by', row.requestor),
      ),
      sections: [],
      conditions: conditionRows(conditionInputs(objects(member(member(body, 'status'), 'conditions')))),
      labels: labelModels(meta.labels),
      annotations: annotationModels(meta.annotations),
    };
  });
  const definition: KindDefinition<RequestRow> = {
    identity,
    type: typeOf(identity),
    kind,
    shortNames,
    namespaced,
    nouns: { one: kind, other: `${kind}s` },
    page: resource,
    tile: GENERIC_TILE,
    model,
    reads: [
      // Approve and Deny in a row's menu are of the version of the request that the row shows.
      '/metadata/resourceVersion',
      '/spec/signerName',
      '/spec/issuerRef/name',
      '/spec/issuerRef/kind',
      '/spec/issuerRef/group',
      '/spec/username',
      '/status/certificate',
      '/status/conditions/*/type',
      '/status/conditions/*/status',
      '/status/conditions/*/reason',
    ],
    columns: [
      column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
      column('status', 'Status', 'fixed', 96, 'left', 'text'),
      column('signer', signerLabel, 'flex', 160, 'left', 'text'),
      column('requestor', 'Requested by', 'flex', 160, 'left', 'text'),
      column('age', 'Age', 'fixed', 59, 'left', 'time'),
    ],
    list: {
      rowMenu: (row) => certificateRowMenu(definition, row),
      rowActions: [APPROVE, DENY],
      defaultSort: { id: 'name', direction: 'asc' },
      identity: { tail: () => 0 },
      filters: resourceFilters(model.record, []),
    },
    fields: [
      { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
      { id: 'status', sortValue: (row) => row.status?.word, display: (row) => statusCell(row.status, `The ${kind} has no status.`) },
      { id: 'signer', sortValue: (row) => row.signer, display: (row) => textCell(row.signer, `The ${kind} names no ${signerLabel.toLowerCase()}.`) },
      { id: 'requestor', sortValue: (row) => row.requestor, display: (row) => textCell(row.requestor, `The ${kind} does not say who asked.`) },
      { id: 'age', sortValue: (row) => row.createdAt, display: (row) => ageCell(row.createdAt, `The ${kind} has no creation time.`) },
    ],
    detail: {
      page: kind.toLowerCase(),
      identity: namespaced ? ['namespace', 'name'] : ['name'],
      overview,
      hostDelete: true,
      useSections: useRequestFacts,
      useSessions: useCertificateDecision,
    },
  };
  return definition;
}

export const certificateSigningRequestDefinition = requestDefinition('CertificateSigningRequest', { group: 'certificates.k8s.io', version: 'v1', resource: 'certificatesigningrequests' }, 'Signer', ['csr']);

/** cert-manager's: listed where the custom resources of its group are, and in no group of the plugin's own. */
export const certificateRequestDefinition = requestDefinition('CertificateRequest', { group: 'cert-manager.io', version: 'v1', resource: 'certificaterequests' }, 'Issuer', ['cr', 'crs']);
