import { useSignalEvents, type SignalEventRow } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { KindSections, KindSectionsInput } from '../definition';
import { problemSection } from '../detail/problemSection';
import { member, text } from '../object';

// Why a claim is not bound. The object says only that it waits: the reason is in what the cluster last said of it.

const NO_EVENT = 'No event yet.';

export function useClaimProblem({ pluginID, shown }: KindSectionsInput): KindSections {
  const phase = text(member(member(shown?.record.body, 'status'), 'phase'));
  const waiting = phase === 'Pending' || phase === 'Lost';
  const read = useSignalEvents({
    subject: { pluginId: pluginID, route: shown?.route ?? { connection: '' }, ...(shown === undefined ? {} : { reference: shown.record.reference }) },
    signal: 'events',
    enabled: waiting && shown !== undefined,
  });
  const sections = useMemo(() => {
    if (!waiting || shown === undefined) {
      return [];
    }

    const storageClass = text(member(member(shown.record.body, 'spec'), 'storageClassName'));
    const said = read.events.reduce<SignalEventRow | undefined>((latest, event) => (latest === undefined || event.at > latest.at ? event : latest), undefined);
    const section = problemSection([{
      key: 'claim',
      word: phase,
      role: phase === 'Lost' ? 'error' : 'attention',
      subject: storageClass === undefined || storageClass === '' ? 'No storage class' : `Storage class ${storageClass}`,
      // A line from the first frame, so that the reason that comes changes no height.
      detail: said?.message ?? NO_EVENT,
      ...(said === undefined ? {} : { note: said.message, at: said.at }),
    }], { of: 'Claim', figure: 'Since' });
    return section === undefined ? [] : [section];
  }, [waiting, phase, shown, read.events]);
  return { sections };
}
