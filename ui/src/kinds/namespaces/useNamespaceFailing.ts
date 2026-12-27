import { useMemo } from 'react';

import { kindsSaid, type KindsSaid } from '../../attention/kinds';
import { failingOf, observe, type Observation } from '../../overview/observation';
import type { NamespaceScope } from '../../sidebar/scope';
import { daemonSetDefinition } from '../daemonsets/definition';
import type { KindDefinition, KindRow } from '../definition';
import { deploymentDefinition } from '../deployments/definition';
import { jobDefinition } from '../jobs/definition';
import { podDefinition } from '../pods/definition';
import { statefulSetDefinition } from '../statefulsets/definition';
import { useKindRows, type UseKindRowsOptions } from '../useKindRows';
import { daemonSetRule, jobRule, podRule, workloadRule, type Rule } from '../verdicts';

// What fails in one Namespace by the rules of the Overview's Workloads table: the same lists, read in that namespace, so that the Namespace's page does not say that there are no findings over an object that its list shows as failing.

function useFailingKind<TRow extends KindRow>(kind: KindDefinition<TRow>, rule: Rule<TRow>, options: UseKindRowsOptions): Observation {
  const view = useKindRows(kind, options);
  const failing = useMemo(() => failingOf(view.rows, rule), [view.rows, rule]);
  const { served, loaded, complete, problem } = observe(kind, view, rule, failing);
  const denied = problem?.denied, cause = problem?.cause;
  return useMemo(() => ({ kind, served, loaded, complete, failing, problem: cause === undefined ? undefined : { denied: denied === true, cause, retry: undefined } }), [kind, served, loaded, complete, failing, denied, cause]);
}

export function useNamespaceFailing(pluginID: string, connectionID: string | undefined, namespace: string | undefined): KindsSaid {
  const scope = useMemo((): NamespaceScope => ({ kind: 'oneOf', namespaces: namespace === undefined ? [] : [namespace] }), [namespace]);
  const options = { pluginID, connectionID: namespace === undefined ? undefined : connectionID, scope };
  const pods = useFailingKind(podDefinition, podRule, options);
  const deployments = useFailingKind(deploymentDefinition, workloadRule, options);
  const statefulSets = useFailingKind(statefulSetDefinition, workloadRule, options);
  const daemonSets = useFailingKind(daemonSetDefinition, daemonSetRule, options);
  const jobs = useFailingKind(jobDefinition, jobRule, options);
  return useMemo(() => kindsSaid([pods, deployments, statefulSets, daemonSets, jobs]), [pods, deployments, statefulSets, daemonSets, jobs]);
}
