import { useMemo } from 'react';

import { bundlesSection } from '../../certs/cards';
import { useCertificateSections, type CertificateSectionsInput } from '../../certs/useCertificateSections';
import { configMapData } from '../data/entries';
import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

// A ConfigMap that holds a CA bundle: the cluster's root bundle, the bundle a webhook or an Ingress controller trusts. Its record holds every value, so the page can tell from the record that a key holds a certificate; it asks the backend
// (`kubernetes.data-inspect.v1`) for what the certificates are only for such a ConfigMap, and says, for each key that holds some, how many and whether the first to end is still valid. A ConfigMap that holds none is not read.

const CERTIFICATE_ARMOUR = '-----BEGIN CERTIFICATE-----';

const UNREAD = { id: 'certificates', title: 'Certificates' } as const;

const configMapSections: CertificateSectionsInput['build'] = (inspection, now, viewer) => [bundlesSection(inspection, now, viewer)];

export function useConfigMapSections({ pluginID, record }: KindSectionsInput): readonly OverviewSection[] {
  const holdsCertificates = useMemo(() => record !== undefined && (configMapData(record)?.entries.some(({ stored }) => stored.kind === 'text' && stored.text.includes(CERTIFICATE_ARMOUR)) ?? false), [record]);
  return useCertificateSections({ pluginID, record, enabled: holdsCertificates, build: configMapSections, unread: UNREAD });
}
