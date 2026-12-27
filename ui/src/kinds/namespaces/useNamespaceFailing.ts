import { useMemo } from 'react';

import { kindsSaid, type KindsSaid } from '../../attention/kinds';
import { useMissingClass } from '../../attention/useMissingClass';
import { observe, type Observation } from '../../overview/observation';
import { useFailingRows } from '../../overview/useFailingRows';
import type { NamespaceScope } from '../../sidebar/scope';
import { daemonSetDefinition } from '../daemonsets/definition';
import type { KindDefinition, KindRow } from '../definition';
import { deploymentDefinition } from '../deployments/definition';
import { jobDefinition } from '../jobs/definition';
import { persistentVolumeClaimDefinition } from '../persistentvolumeclaims/definition';
import { podDefinition } from '../pods/definition';
import { statefulSetDefinition } from '../statefulsets/definition';
import { useKindRows, type KindView } from '../useKindRows';
import { daemonSetRule, jobRule, podRule, workloadRule, type Rule } from '../verdicts';

// What fails in one Namespace by the rules of the Overview's Workloads table: the same lists, read in that namespace, so that the Namespace's page does not say that there are no findings over an object that its list shows as failing.

function useFailing<TRow extends KindRow>(kind: KindDefinition<TRow>, rule: Rule<TRow>, view: KindView<TRow>): Observation {
  const failing = useFailingRows(view.rows, rule);
  const { served, loaded, complete, problem } = observe(kind, view, rule, failing);
  const denied = problem?.denied, cause = problem?.cause;
  const { rows } = view;
  return useMemo(() => ({ kind, served, loaded, complete, failing, rows, problem: cause === undefined ? undefined : { denied: denied === true, cause, retry: undefined } }), [kind, served, loaded, complete, failing, rows, denied, cause]);
}

export function useNamespaceFailing(pluginID: string, connectionID: string | undefined, namespace: string | undefined): KindsSaid {
  const scope = useMemo((): NamespaceScope => ({ kind: 'oneOf', namespaces: namespace === undefined ? [] : [namespace] }), [namespace]);
  const options = { pluginID, connectionID: namespace === undefined ? undefined : connectionID, scope };
  const pods = useFailing(podDefinition, podRule, useKindRows(podDefinition, options));
  const deployments = useFailing(deploymentDefinition, workloadRule, useKindRows(deploymentDefinition, options));
  const statefulSets = useFailing(statefulSetDefinition, workloadRule, useKindRows(statefulSetDefinition, options));
  const daemonSets = useFailing(daemonSetDefinition, daemonSetRule, useKindRows(daemonSetDefinition, options));
  const jobs = useFailing(jobDefinition, jobRule, useKindRows(jobDefinition, options));
  // Of the claims, what none but the page can see: a class that does not exist.
  const claimRows = useKindRows(persistentVolumeClaimDefinition, options);
  const missing = useMissingClass(pluginID, options.connectionID, claimRows.rows);
  const claims = useFailing(persistentVolumeClaimDefinition, missing.rule, claimRows);
  return useMemo(() => {
    const said = kindsSaid([pods, deployments, statefulSets, daemonSets, jobs, claims]);
    return { ...said, reading: said.reading || missing.reading };
  }, [pods, deployments, statefulSets, daemonSets, jobs, claims, missing.reading]);
}
