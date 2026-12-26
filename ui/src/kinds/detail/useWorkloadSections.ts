import { useMemo, useState } from 'react';

import { useWorkloadUsage } from '../../metrics/workload';
import type { KindSections, KindSectionsInput } from '../definition';
import { member, text } from '../object';

import { controllerOf, replicaSetsSection, rolloutSection, uidOf, type WorkloadKind } from './rollout';
import { useWorkloadObjects } from './useWorkloadObjects';

// What the page of a workload says of its Pods: how the rollout stands, and what they use between them.

/** A Pod that has neither succeeded nor failed: one that is, or is to be, at work. An evicted one is not a Pod that is not ready. */
function lives(body: unknown): boolean {
  const phase = text(member(member(body, 'status'), 'phase'));
  return phase !== 'Succeeded' && phase !== 'Failed';
}
/** A Pod that uses something: one at work that has a node. */
const runs = (body: unknown): boolean => lives(body) && text(member(member(body, 'spec'), 'nodeName')) !== undefined;

export function useWorkloadSections(kind: WorkloadKind, { pluginID, shown, resolve }: KindSectionsInput): KindSections {
  const namespace = text(member(member(shown?.record.body, 'metadata'), 'namespace'));
  const read = useWorkloadObjects(pluginID, shown?.route.connection, namespace, kind === 'Deployment');
  const uid = shown === undefined ? undefined : uidOf(shown);
  const owned = useMemo(() => {
    if (read.phase !== 'ready' || uid === undefined) {
      return undefined;
    }

    const sets = read.sets.filter((set) => controllerOf(set) === uid);
    const owners = new Set(kind === 'Deployment' ? sets.map((set) => uidOf(set)) : [uid]);
    const all = read.pods.filter((pod) => {
      const by = controllerOf(pod);
      return by !== undefined && owners.has(by);
    });
    const pods = all.filter((pod) => lives(pod.record.body));
    // A finished Pod is still one that a source counts.
    return { sets, pods, running: pods.filter((pod) => runs(pod.record.body)), has: all.length };
  }, [kind, read.phase, read.pods, read.sets, uid]);
  const untold = read.untold === undefined ? undefined : read.phase === 'denied' ? `You may not list the ${read.untold}.` : `The ${read.untold} could not be read.`;
  const usage = useWorkloadUsage(pluginID, kind, shown, untold === undefined ? owned?.running : null, untold, owned?.has);
  const [all, setAll] = useState(false);
  if (shown === undefined) {
    return { sections: [] };
  }
  if (untold !== undefined) {
    return { sections: usage };
  }

  const rollout = rolloutSection(kind, shown, owned?.pods, owned?.sets ?? []);
  const sets = owned === undefined ? undefined : replicaSetsSection(shown, owned.sets, resolve, all, () => {
    setAll((was) => !was);
  });
  return { sections: [...(rollout === undefined ? [] : [rollout]), ...usage, ...(sets === undefined ? [] : [sets])] };
}

/** The `useSections` of a workload: what is wrong with it (`./workloadProblem.ts`), and then how its Pods stand and what they use. */
export function workloadSections(kind: WorkloadKind, useProblem: (input: KindSectionsInput) => KindSections): (input: KindSectionsInput) => KindSections {
  return function useBoth(input) {
    const problem = useProblem(input);
    const pods = useWorkloadSections(kind, input);
    return { ...problem, sections: [...problem.sections, ...pods.sections] };
  };
}
