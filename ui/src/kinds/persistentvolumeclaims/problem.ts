import { useSignalEvents, type SignalEventRow } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { KindSections, KindSectionsInput } from '../definition';
import { latestOf, problemSection } from '../detail/problemSection';
import { member, text } from '../object';

// Why a claim is not bound. The object says only that it waits, which it may rightly do (for its first consumer, for a provisioner at work): what is wrong is in what the cluster said of it, so there is a problem only once it said so.

/** The claim waits for its first consumer, as it should. */
const WAITS = 'WaitForFirstConsumer';
/** A warning, or that no volume can be found for the claim, which the cluster says in a plain event. */
const tells = ({ severity, reason }: SignalEventRow): boolean => severity === 'warning' || reason === 'FailedBinding';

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

    // What was said last wins: that it waits for its consumer takes back an older warning.
    const last = latestOf(read.events.filter((event) => tells(event) || event.reason === WAITS));
    const said = last?.reason === WAITS ? undefined : last;
    if (phase === 'Pending' && said === undefined) {
      return [];
    }

    const storageClass = text(member(member(shown.record.body, 'spec'), 'storageClassName'));
    const section = problemSection([{
      key: 'claim',
      word: phase,
      role: phase === 'Lost' ? 'error' : 'attention',
      subject: storageClass === undefined || storageClass === '' ? 'None' : storageClass,
      ...(said === undefined ? {} : { detail: said.message, note: said.message, at: said.at }),
    }], { of: 'Storage class', figure: 'Since' }, undefined, [phase === 'Lost' ? 'kubernetes/claim.lost' : 'kubernetes/claim.no-volume']);
    return section === undefined ? [] : [section];
  }, [waiting, phase, shown, read.events]);
  return { sections };
}
