import { useMemo } from 'react';

import { certificateSection, registriesSection, tokenSection } from '../../certs/cards';
import { useCertificateSections, type CertificateSectionsInput } from '../../certs/useCertificateSections';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

import { secretRow } from './row';

// What a Secret's Overview says that only its keys' values can tell, from the backend (`kubernetes.data-inspect.v1`: the page never holds a Secret's value): the certificate of a TLS Secret and whether its private key belongs to it, the registries a pull
// Secret has credentials for and as whom, and the claims of a service account's token. The backend answers the public half and drops the rest: a private key is its kind and its owner, a pull Secret has no password in it and a token is its claims. The page asks
// for the types that hold such a thing and for no other: a Secret of any other type is not read for its Overview (its Data tab asks for a key when a person presses View certificate).

const TLS = 'kubernetes.io/tls';
const PULL = ['kubernetes.io/dockerconfigjson', 'kubernetes.io/dockercfg'] as const;
const TOKEN = 'kubernetes.io/service-account-token';

/** The key of a TLS Secret that holds its certificate. */
const TLS_CERTIFICATE = 'tls.crt';

const NOTHING = { id: 'unread', title: 'Secret' } as const;
const UNREAD = {
  tls: { id: 'certificate', title: 'Certificate' },
  pull: { id: 'registries', title: 'Registries' },
  token: { id: 'token', title: 'Token' },
} as const;

/** The sections of an answer for a Secret: what it holds of each of the three. */
const secretSections: CertificateSectionsInput['build'] = (inspection, now, viewer, primaryKey) => [
  certificateSection(inspection, now, viewer, primaryKey),
  inspection.pullSecret === undefined ? undefined : registriesSection(inspection.pullSecret),
  inspection.token === undefined ? undefined : tokenSection(inspection.token, now),
];

export function useSecretSections({ pluginID, record }: KindSectionsInput): readonly OverviewSection[] {
  const type = useMemo(() => (record === undefined ? undefined : secretRow(record).type), [record]);
  const unread = type === TLS ? UNREAD.tls : type === TOKEN ? UNREAD.token : type !== undefined && (PULL as readonly string[]).includes(type) ? UNREAD.pull : undefined;
  return useCertificateSections({ pluginID, record, enabled: unread !== undefined, primaryKey: TLS_CERTIFICATE, build: secretSections, unread: unread ?? NOTHING });
}
