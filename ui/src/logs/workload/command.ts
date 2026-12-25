import type { PageHeaderCommand } from '@omniviewdev/kit';
import type { PanelHostV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, member } from '../../kinds/object';
import { logsCommand } from '../command';

import { workloadLogTarget, type WorkloadKind } from './target';

// The Logs command of a workload's header, for a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet and a Job alike: what pressing it does, and why it cannot be pressed. It asks the host, through the panel handle the
// host gave the page (`ctx.panel`), to open a session in ITS Logs tool for this workload's descriptor (`./target.ts`). The press, and the reason of a host that predates the handle, are the shared command's (`../command.ts`).
//
// What is the workload's is when it has no logs. A workload with no pod has nothing to read, and the backend would open a session that can only wait, so the command says so before it opens one, the way the kit's pattern
// for a command that cannot be used does. Whether it has pods is read from the status the page already holds, and the page holds it live (K8G-41: no read to decide it): each kind says which counts of its status are pods
// (`podCounts`), and none of them above zero is no pod. The API leaves a count that is zero out of the object, so a count the status does not carry is zero, and a workload with no status has none. The command is made on every
// render of the page, so the counts are read from the record's own tree of values, with nothing converted or kept: a few property reads.

export type WorkloadLogsInputs = {
  /** The id the plugin is installed under, which the host tells a page. */
  readonly plugin: string;
  /** What the page gets of the host's bottom panel; absent on a host that predates it. */
  readonly panel: PanelHostV1 | undefined;
  readonly kind: WorkloadKind;
  /** The workload's record as the host holds it: the verified, current one of this page. Absent while the page reads it again or has lost it, and then there is nothing to open a session from. */
  readonly record: HostRecord | undefined;
  /** The counts of the kind's status that are its pods (`status.replicas` of a Deployment; `active`, `succeeded`, `failed` and `terminating` of a Job): it has pods when any of them is above zero. */
  readonly podCounts: readonly string[];
  /** The workload's identity: the namespace and the name its page was asked for. */
  readonly namespace: string;
  readonly name: string;
  /** What the frame calls the connection: the tab's muted qualifier. */
  readonly scope: string;
  /** The page the command is on, which is the workload's own. */
  readonly route: RouteV1;
};

/**
 * The Logs command of one CronJob, which reads the Pods of the Jobs it controls. Its status counts no Pods: one that has not run has made none, and one that has may have kept the Jobs of earlier runs, which only reading them says.
 */
export function cronJobLogsCommand({ panel, record, ...target }: Omit<WorkloadLogsInputs, 'podCounts'>): PageHeaderCommand {
  const open = record === undefined
    ? `Logs need the current ${target.kind.kind} in this connection.`
    : member(member(record.record.body, 'status'), 'lastScheduleTime') === undefined
      ? `This ${target.kind.kind} has not run yet, so it has no logs to read.`
      : () => workloadLogTarget({ ...target, record });
  return { id: 'logs', label: 'Logs', ...logsCommand(panel, open) };
}

/** Whether the status of the record counts any pod: a count above zero among the ones the kind names. A count is the whole number the API writes it as; a string that reads like a number is not one. Forward port reads its own counts the same way (`../../forward/workload.ts`). */
export function hasPods({ record }: HostRecord, podCounts: readonly string[]): boolean {
  const status = member(record.body, 'status');
  return podCounts.some((name) => (count(member(status, name)) ?? 0) > 0);
}

/**
 * The Logs command of one workload. The host's reason comes first, then that the page has no current record of the workload to open the session from, then that the workload has no pods. Pressing it again for
 * the same workload asks the host again with the same descriptor id; what the host does with a workload that already has a session is the host's.
 */
export function workloadLogsCommand({ panel, record, podCounts, ...target }: WorkloadLogsInputs): PageHeaderCommand {
  const open = record === undefined
    ? `Logs need the current ${target.kind.kind} in this connection.`
    : hasPods(record, podCounts)
      ? () => workloadLogTarget({ ...target, record })
      : `This ${target.kind.kind} has no pods, so it has no logs to read.`;
  return { id: 'logs', label: 'Logs', ...logsCommand(panel, open) };
}
