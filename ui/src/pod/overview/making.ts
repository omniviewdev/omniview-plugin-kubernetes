import { useSignalEvents, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { latestOf, type Problem } from '../../kinds/detail/problemSection';

import type { PodProblems } from './problems';

// Why a container is still being made. The Pod says only that it is: the reason (a volume that cannot be mounted, a sandbox that cannot be set up) is in the cluster's warnings of it.

/** What the latest warning says, or nothing: a container that only takes its time is no problem. A warning of the scheduler is of before the Pod had a node. */
export function useMakingProblem(pluginID: string, record: HostRecord | undefined, making: PodProblems['making']): Problem | undefined {
  const read = useSignalEvents({
    subject: { pluginId: pluginID, route: record?.route ?? { connection: '' }, ...(record === undefined ? {} : { reference: record.record.reference }) },
    signal: 'events',
    enabled: making !== undefined && record !== undefined,
  });
  return useMemo(() => {
    const said = making === undefined ? undefined : latestOf(read.events.filter(({ severity, reason }) => severity === 'warning' && reason !== 'FailedScheduling'));
    return said === undefined || making === undefined ? undefined : { key: 'making', word: making.word, role: 'attention', subject: making.subject, detail: said.message, note: said.message, at: said.at };
  }, [making, read.events]);
}
