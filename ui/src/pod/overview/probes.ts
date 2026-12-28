import { useSignalEvents, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { latestOf, type Problem } from '../../kinds/detail/problemSection';
import { podDetail } from '../data/object';

import type { PodProblems } from './problems';

// What the kubelet said of a probe that failed. The Pod's status says only that a container is not ready, or that a signal ended it: which probe, and what it was answered, is in the Pod's events. What a container killed
// for its liveness wrote last says nothing of why.

/** The exit of a container that a signal ended, as the kubelet ends one that fails its liveness or startup probe. */
const SIGNALLED = new Set([137, 143]);
const KILLING = /^(?:Liveness|Startup) probe failed/;

/** The container whose problem may be a probe's: it is not ready, or a signal ended its last run. */
export function probed(record: HostRecord, found: PodProblems): string | undefined {
  const { containerStatuses = [] } = podDetail(record).status;
  return found.problems.find(({ key, word }) => {
    if (word === 'Not ready') {
      return true;
    }

    const status = containerStatuses.find(({ name }) => name === key);
    return word !== 'OOMKilled' && SIGNALLED.has((status?.state?.terminated ?? status?.lastState?.terminated)?.exitCode ?? 0);
  })?.key;
}

/** The problems with what the kubelet said of the probe in the row of the container it is of, once the events are read. They are read only where a probe can be the cause. */
export function useProbeWords(pluginID: string, record: HostRecord | undefined, found: PodProblems | undefined, problems: readonly Problem[] | undefined): readonly Problem[] | undefined {
  const container = record === undefined || found === undefined ? undefined : probed(record, found);
  const read = useSignalEvents({
    subject: { pluginId: pluginID, route: record?.route ?? { connection: '' }, ...(record === undefined ? {} : { reference: record.record.reference }) },
    signal: 'events',
    enabled: container !== undefined,
  });
  return useMemo(() => {
    const said = container === undefined ? undefined : latestOf(read.events.filter(({ severity, reason }) => severity === 'warning' && reason === 'Unhealthy'));
    if (said === undefined) {
      return problems;
    }

    return problems?.map((problem) =>
      problem.key === container && (problem.word === 'Not ready' || KILLING.test(said.message)) ? { ...problem, detail: said.message, note: said.message } : problem,
    );
  }, [container, read.events, problems]);
}
