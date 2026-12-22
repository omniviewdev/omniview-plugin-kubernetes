import { useBinding, type BindingProjection, type DataPhase, type HostRecord, type ObjectBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo, useState } from 'react';

import { useFreshAnswer } from '../graphRefresh';
import type { KindSections } from '../kinds/definition';
import { card, presentSections, textFact } from '../kinds/detail/overview';
import { useNow } from '../overview/useNow';

import { certificateFactsSection, type Viewer } from './cards';
import { CERTIFICATE_FACTS, certificateFactsOf } from './facts';
import { InspectedSheet } from './InspectedSheet';
import { nextChange } from './validity';

// The certificate card of a TLS Secret, from the facts of its record. The page reads the Secret through an `object` binding whose projection names the six facts and one field of the body, so the host tells it those and no more, and the card costs the
// plugin nothing it does not already do to make the record. The viewer is the backend's full description of the keys (`InspectedSheet`), read only while a person has it open.

const PROJECTION: BindingProjection = { fields: ['/type'], facts: CERTIFICATE_FACTS };

const KEY = 'tls.crt';

/** What is said when the record did not come, by the phase of the binding: the cluster refused the read, the object is not the one that was shown, or the read failed (and asking again may help). */
const UNREAD: Readonly<Partial<Record<DataPhase, { readonly words: string; readonly retry: boolean }>>> = {
  denied: { words: 'The cluster refused the read', retry: true },
  'not-found': { words: 'The object changed', retry: false },
  replaced: { words: 'The object changed', retry: false },
  failed: { words: 'Could not be read', retry: true },
  unavailable: { words: 'Could not be read', retry: true },
};

export type CertificateFactsInput = {
  readonly pluginID: string;
  readonly record: HostRecord | undefined;
  /** Whether this object is a TLS Secret: the only kind whose record carries the facts. */
  readonly enabled: boolean;
};

export function useCertificateFactsSections({ pluginID, record, enabled }: CertificateFactsInput): KindSections {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<ObjectBinding | undefined>(
    () => (enabled && route !== undefined && reference !== undefined ? { source: 'object', plugin: pluginID, subject: { route, reference } } : undefined),
    [enabled, pluginID, route, reference],
  );
  const { data, state: bound, generation, refresh } = useBinding(binding, PROJECTION);
  // What the runtime keeps after the host took its answer back (`replaced`, `not-found`, `denied`) is no answer until a new delivery: nothing of it is decoded, drawn or opened.
  const identity = JSON.stringify([reference?.address, reference?.incarnation]);
  const { answer, state } = useFreshAnswer(identity, data, bound, generation);
  const certificate = useMemo(() => certificateFactsOf(answer?.facts), [answer]);
  const now = useNow((at) => nextChange(certificate === undefined ? [] : [{ notBefore: certificate.notBefore, notAfter: certificate.notAfter }], at));
  // The viewer is open for one incarnation of the object: an object made again under its name is another object, and the viewer of the one before does not come back for it.
  const [opened, setOpened] = useState<string>();
  const retry = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  const incarnation = reference?.incarnation ?? '';
  const name = reference?.address.id ?? '';
  const { phase } = state;
  // The viewer is offered by the card of the facts, and only while that card is drawn with its control: the facts are held, or the read is whole. Withdrawn, it closes and its state is cleared, so it is not open again when the facts return.
  const offered = binding !== undefined && (certificate !== undefined || phase === 'ready');
  const open = offered && opened === incarnation;
  if (opened !== undefined && !open) {
    setOpened(undefined);
  }
  const sections = useMemo(() => {
    if (binding === undefined) {
      return [];
    }

    // What was drawn stays drawn when a later read fails, as the host keeps the record: the facts of a record it still holds are the last it confirmed.
    if (certificate === undefined) {
      if (phase === 'ready') {
        return presentSections(certificateFactsSection(undefined, now, viewerOf(setOpened, incarnation)));
      }

      const unread = UNREAD[phase];
      return unread === undefined
        ? []
        : presentSections(card('certificate', 'Certificate', [textFact('unread', 'Certificate', unread.words)], { placement: 'main', priority: 15, ...(unread.retry ? { action: { label: 'Retry', onSelect: retry } } : {}) }));
    }

    return presentSections(certificateFactsSection(certificate, now, viewerOf(setOpened, incarnation)));
  }, [binding, certificate, phase, now, incarnation, retry]);
  // The sheet is the page's to mount, once, in its layer.
  return { sections, ...(open ? { layer: <InspectedSheet pluginID={pluginID} record={record} sourceKey={KEY} object={name} onClose={() => { setOpened(undefined); }} /> } : {}) };
}

/** The control that opens the viewer, for the one incarnation the card is of. */
function viewerOf(setOpened: (incarnation: string | undefined) => void, incarnation: string): Viewer {
  return { open: () => { setOpened(incarnation); } };
}
