import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { card, presentSections, textFact, type OverviewSection } from '../kinds/detail/overview';
import { useNow } from '../overview/useNow';

import { periodsOf, type Viewer } from './cards';
import { CertificateSheet } from './CertificateSheet';
import type { Inspection } from './model';
import { useInspectionRead, type InspectionFailure } from './useInspectionRead';
import { nextChange } from './validity';

// What an Overview adds from the backend's description of the keys of an object (`useInspectionRead`): the sections its owner builds from the answer, the viewer they open, and what is said when the answer did not come. The owner (a kind) decides
// whether its objects ask at all; the sections are the answer's, drawn by the one generic page.

const UNREAD_WORDS: Readonly<Record<InspectionFailure, string>> = {
  refused: 'The cluster refused the read',
  changed: 'The object changed',
  failed: 'Could not be read',
};

export type CertificateSectionsInput = {
  readonly pluginID: string;
  readonly record: HostRecord | undefined;
  /** Whether this object has anything to ask. */
  readonly enabled: boolean;
  /** The key the viewer opens on, for an owner that knows which key is the main one. */
  readonly primaryKey?: string | undefined;
  /** The sections of an answer, at the page's clock: a function that does not change. */
  readonly build: (inspection: Inspection, now: number, viewer: Viewer, primaryKey: string | undefined) => ReadonlyArray<OverviewSection | undefined>;
  /** The section that says the answer did not come, by the name of what it would have said. */
  readonly unread: { readonly id: string; readonly title: string };
};

export function useCertificateSections({ pluginID, record, enabled, primaryKey, build, unread }: CertificateSectionsInput): readonly OverviewSection[] {
  const { read, retry } = useInspectionRead({ pluginID, record, enabled });
  // The viewer is open for one incarnation of the object: an object made again under its name is another object, and the viewer of the one before does not come back for it.
  const [opened, setOpened] = useState<string>();
  const inspection = read.kind === 'ready' ? read.value : undefined;
  const now = useNow((at) => nextChange(periodsOf(inspection), at));
  const incarnation = record?.record.reference.incarnation ?? '';
  const name = record?.record.reference.address.id ?? '';
  const open = opened === incarnation && inspection !== undefined;
  return useMemo(() => {
    if (read.kind === 'failed') {
      const words = UNREAD_WORDS[read.why];
      return presentSections(card(unread.id, unread.title, [textFact('unread', unread.title, words)], { placement: 'main', priority: 15, ...(read.why === 'changed' ? {} : { action: { label: 'Retry', onSelect: retry } }) }));
    }

    if (inspection === undefined) {
      return [];
    }

    const viewer: Viewer = {
      open: () => { setOpened(incarnation); },
      layer: open ? <CertificateSheet read={read} retry={retry} sourceKey={primaryKey} object={name} onClose={() => { setOpened(undefined); }} /> : undefined,
    };
    return presentSections(...build(inspection, now, viewer, primaryKey));
  }, [read, inspection, retry, unread, build, now, open, incarnation, name, primaryKey]);
}
