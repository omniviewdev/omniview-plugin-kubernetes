import { createElement, Fragment, useMemo } from 'react';

import { certificateSection, registriesSection, tokenSection } from '../../certs/cards';
import { useCertificateFactsSections } from '../../certs/useCertificateFactsSections';
import { useCertificateSections, type CertificateSectionsInput } from '../../certs/useCertificateSections';
import type { KindSections, KindSectionsInput } from '../definition';

import { secretRow } from './row';

// What a Secret's Overview says that only its keys' values can tell (the page never holds a Secret's value): the certificate of a TLS Secret and whether its private key belongs to it, the registries a pull Secret has credentials for and as whom, and the
// claims of a service account's token. The certificate of a TLS Secret is facts of its record (`../../certs/facts.ts`), which the plugin derives while it builds the record, so its card asks the backend for nothing, and the viewer it opens reads the Secret
// only while a person has it open. The registries and the claims are the backend's description of the keys (`kubernetes.data-inspect.v1`, a `read` binding that follows its object): it answers the public half and drops the rest, so a pull Secret has no
// password in it and a token is its claims. The page asks for the types that hold such a thing and for no other: a Secret of any other type is not read for its Overview (its Data tab asks for a key when a person presses View certificate).

const TLS = 'kubernetes.io/tls';
const PULL = ['kubernetes.io/dockerconfigjson', 'kubernetes.io/dockercfg'] as const;
const TOKEN = 'kubernetes.io/service-account-token';

/** The key of a TLS Secret that holds its certificate. */
const TLS_CERTIFICATE = 'tls.crt';

const NOTHING = { id: 'unread', title: 'Secret' } as const;
const UNREAD = {
  pull: { id: 'registries', title: 'Registries' },
  token: { id: 'token', title: 'Token' },
} as const;

/** The sections of an answer for a Secret that is not a TLS one: what it holds of each of the three (a token Secret's CA is a certificate too). */
const secretSections: CertificateSectionsInput['build'] = (inspection, now, viewer, primaryKey) => [
  certificateSection(inspection, now, viewer, primaryKey),
  inspection.pullSecret === undefined ? undefined : registriesSection(inspection.pullSecret),
  inspection.token === undefined ? undefined : tokenSection(inspection.token, now),
];

export function useSecretSections({ pluginID, record }: KindSectionsInput): KindSections {
  const type = useMemo(() => (record === undefined ? undefined : secretRow(record).type), [record]);
  const tls = useCertificateFactsSections({ pluginID, record, enabled: type === TLS });
  const unread = type === TOKEN ? UNREAD.token : type !== undefined && (PULL as readonly string[]).includes(type) ? UNREAD.pull : undefined;
  const inspected = useCertificateSections({ pluginID, record, enabled: unread !== undefined, primaryKey: TLS_CERTIFICATE, build: secretSections, unread: unread ?? NOTHING });
  const sections = useMemo(() => (tls.sections.length === 0 ? inspected.sections : inspected.sections.length === 0 ? tls.sections : [...tls.sections, ...inspected.sections]), [tls.sections, inspected.sections]);
  // The two viewers are the page's to mount, once, in its layer.
  const layer = tls.layer === undefined || inspected.layer === undefined ? (tls.layer ?? inspected.layer) : createElement(Fragment, null, tls.layer, inspected.layer);
  return layer === undefined ? { sections } : { sections, layer };
}
