import type { Cell } from '@omniviewdev/kit';
import { useBinding, useResourceTypes, type HostRecord, type QueryScope, type ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { nextChange, validityLine, validityOf } from '../../certs/validity';
import { useNow } from '../../overview/useNow';
import { certificateState, expiryOf } from '../certificates/certificate';
import type { KindSections, KindSectionsInput } from '../definition';
import { statusCell } from '../display';
import { timeOf } from '../fields';
import { member, text } from '../object';
import { statusOf } from '../status';

import { ingressTls, tlsRows, tlsSection } from './detail';

// What an Ingress's page says of the certificate behind a TLS entry: the state and the days of cert-manager's Certificate that writes the named Secret. The Secret itself is never read, for it holds the private key:
// where no such Certificate answers, the certificate is `Not read`, and the Secret is linked as before.

const CERTIFICATES = 'k8s:cert-manager.io/certificates';
const NOT_READ: Cell = { kind: 'text', text: 'Not read' };
const NO_RECORDS: readonly HostRecord[] = [];

const secretOf = (host: HostRecord) => text(member(member(host.record.body, 'spec'), 'secretName'));
const beginOf = (body: unknown) => timeOf(text(member(member(body, 'status'), 'notBefore'))) ?? 0;

function certificateCell({ record: { body } }: HostRecord, now: number): Cell {
  const word = certificateState(body) ?? 'Unknown';
  const role = statusOf(word)?.role;
  const notAfter = expiryOf(body);
  if (notAfter === undefined) {
    return statusCell({ word, role }, 'The Certificate reports no state.');
  }

  const notBefore = beginOf(body);
  const validity = validityOf(notBefore, notAfter, now);
  // A certificate that is over, or nearly, says so in its colour whatever cert-manager says of it.
  const worst = validity.state === 'expired' ? 'error' : validity.state === 'expiring' && role !== 'error' ? 'attention' : role;
  return statusCell({ word: `${word} · ${validityLine(validity, notBefore, now)}`, role: worst }, 'The Certificate reports no state.');
}

export function useIngressCertificates({ pluginID, shown, resolve }: KindSectionsInput): KindSections {
  const tls = shown === undefined ? [] : ingressTls(member(shown.record.body, 'spec'));
  const namespace = shown?.record.reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value;
  const connection = shown?.route.connection ?? '';
  const asked = namespace !== undefined && tls.some((entry) => entry.secretName !== undefined);
  const route = useMemo(() => ({ connection }), [connection]);
  const { resourceTypes } = useResourceTypes({ pluginID, route, enabled: asked });
  const served = resourceTypes.data?.some((entry) => entry.type === CERTIFICATES);
  const scope = useMemo<QueryScope>(() => [{ dimension: 'namespace', match: 'oneOf', values: [namespace ?? ''] }], [namespace]);
  const binding: ResourcesBinding | undefined = asked && served === true ? { source: 'resources', plugin: pluginID, connection, type: CERTIFICATES, scope } : undefined;
  const { data = NO_RECORDS, state } = useBinding(binding);
  const found = new Map(tls.flatMap(({ secretName }) => {
    const certificate = secretName === undefined ? undefined : data.find((host) => secretOf(host) === secretName);
    return certificate === undefined ? [] : [[secretName!, certificate] as const];
  }));
  const now = useNow((at) => nextChange([...found.values()].flatMap(({ record: { body } }) => {
    const notAfter = expiryOf(body);
    return notAfter === undefined ? [] : [{ notBefore: beginOf(body), notAfter }];
  }), at));
  if (!asked) {
    return { sections: [] };
  }

  // Nothing is said while the answer is on its way.
  const unanswered = served === undefined ? resourceTypes.error === undefined : served && (state.phase === 'loading' || state.phase === 'idle');
  const section = tlsSection(tlsRows(tls, namespace, resolve, (secretName) => {
    const certificate = found.get(secretName);
    return certificate !== undefined ? certificateCell(certificate, now) : unanswered ? undefined : NOT_READ;
  }));
  return { sections: section === undefined ? [] : [section] };
}
