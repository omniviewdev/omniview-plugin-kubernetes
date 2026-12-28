import type { Observation } from '../overview/observation';

import type { Failing, ListedPod } from './failing';
import type { AttentionRow, Unread } from './model';

// What the reads of the kinds of the Workloads table say to Needs attention, on both pages that have it: what fails, what cannot be listed, and whether all has been read.

export type KindsSaid = {
  readonly failing: readonly Failing[];
  /** All the Pods that are read, failing or not. */
  readonly pods?: readonly ListedPod[] | undefined;
  readonly unreadable: readonly Unread[];
  /** A read is on its way: that nothing fails is not known yet. */
  readonly reading: boolean;
};

export function kindsSaid(observations: readonly Observation[]): KindsSaid {
  const served = observations.filter((observation) => observation.served);
  return {
    pods: served.find(({ kind }) => kind.type === 'k8s:/pods')?.rows,
    failing: served.flatMap(({ kind, failing }) => failing.map(({ word, role, row }): Failing => ({
      type: kind.type,
      noun: kind.nouns.one,
      name: row.name,
      namespace: row.namespace,
      word,
      role,
      controller: (row as { readonly controller?: Failing['controller'] }).controller,
      address: row.resourceReference?.address,
    }))),
    unreadable: served.flatMap(({ kind, problem }): readonly Unread[] => {
      if (problem === undefined) {
        return [];
      }

      const row: AttentionRow = { id: `${kind.page}:unreadable`, mark: 'attention', title: `${kind.nouns.other} can't be listed`, detail: { text: problem.cause } };
      return [{ type: kind.type, denied: problem.denied, row }];
    }),
    reading: served.some(({ complete, problem, unread }) => !complete && problem === undefined && unread !== true),
  };
}
