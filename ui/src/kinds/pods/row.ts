import type { KindRow, Ratio } from '../definition';
import { identityOf, rowModel } from '../rows';
import { statusOf, type KindStatus } from '../status';

import { podIP, podNode, podReady, podRestarts } from './fields';
import { podObject, type ContainerStatus, type PodObject } from './pod';
import { podStatusWord } from './status';

/** What the list holds of one Pod. A field the object does not hold is undefined. */
export type PodRow = KindRow & {
  readonly ready: Ratio | undefined;
  readonly status: KindStatus | undefined;
  readonly restarts: number | undefined;
  readonly node: string | undefined;
  readonly ip: string | undefined;
  readonly controlledBy?: string;
  readonly controller?: PodObject['controller'];
  readonly qos?: string;
  readonly containers?: { readonly text: string; readonly tip: string };
};

function podContainers({ spec, status }: PodObject): PodRow['containers'] {
  const names: string[] = [];
  const details: string[] = [];
  function add(
    containers: readonly { readonly name?: string }[] | undefined,
    statuses: readonly ContainerStatus[] | undefined,
    kind: string,
  ) {
    for (const { name } of containers ?? []) {
      if (!name) {
        continue;
      }

      const report = statuses?.find((candidate) => candidate.name === name);
      const state = report?.state;
      const word =
        state?.waiting !== undefined
          ? state.waiting.reason || 'Waiting'
          : state?.terminated !== undefined
            ? state.terminated.reason || 'Terminated'
            : state?.running !== undefined
              ? report?.ready === false
                ? 'Running, not ready'
                : 'Running'
              : 'No state reported';
      names.push(name);
      details.push(`${name} (${kind}): ${word}`);
    }
  }
  add(spec?.containers, status?.containerStatuses, 'app');
  add(spec?.initContainers, status?.initContainerStatuses, 'init');

  return names.length === 0 ? undefined : { text: names.join(', '), tip: details.join('; ') };
}

// The Pod's rows: one per record object, computed once (`../rows.ts`). The status word is kubectl's STATUS, and its role is the one table's (`../status.ts`). A row keeps the record it came from (`podRecord`): its menu and the
// page it opens publish the Pod's own facts (`../../extensions/pod.ts`), which the list's row does not hold.
export const {
  row: podRow,
  rows: podRows,
  searchText: podSearchText,
  record: podRecord,
} = rowModel(
  (host): PodRow => {
    const pod = podObject(host);
    return {
      ...identityOf(host, pod, true),
      ready: podReady(pod),
      status: statusOf(podStatusWord(pod)),
      restarts: podRestarts(pod),
      node: podNode(pod),
      ip: podIP(pod),
      containers: podContainers(pod),
      controlledBy: pod.controller && `${pod.controller.kind}/${pod.controller.name}`,
      controller: pod.controller,
      qos: pod.status?.qosClass,
    };
  },
  (row) => [
    row.name,
    row.namespace,
    row.ready === undefined ? '' : `${row.ready.ready}/${row.ready.total}`,
    row.status?.word,
    row.restarts?.toString(),
    row.node,
    row.ip,
    row.containers?.text,
    row.containers?.tip,
    row.controlledBy,
    row.qos,
  ],
  true,
  // A Pod says `Terminating` of its own, as kubectl does.
  true,
);
