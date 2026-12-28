import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { KindSessionInput, KindSessions } from '../kinds/definition';
import { hasPods, workloadLogsCommand } from '../logs/workload/command';
import type { WorkloadKind } from '../logs/workload/target';
import type { TemplateSubject } from '../podspec/subject';

import { forwardBody, workloadSelects } from './body';
import { tcpPortsOf, type DeclaredPort } from './ports';
import { needsCurrent, NO_FORWARDING, useForward } from './useForward';

// The workload owns Logs and the port choices in overflow. The host's forwarder uses the workload selector to choose a running Pod.
// The ports come from regular containers in the Pod template. The request includes the selector, which the reference does not carry.
//
// What it cannot do it says why, in the item itself (the Menu's tip), in the order the person can act on: the host has no forwarding of ports, the page has no current record of the workload, the workload has no selector that finds Pods by labels (the
// forwarder refuses a `matchExpressions` selector), its template declares no TCP port, and it has no pod that runs now.

type WorkloadSessionOptions = {
  /** Read the definition lazily; the adapter is created inside that definition. */
  readonly kind: () => WorkloadKind;
  /** Reserve the primary for the catalog on workloads whose main control is a rollout action. */
  readonly primaryLogs?: true;
  /** The counts of the kind's status that are its pods, for Logs (`../logs/workload/command.ts`): a finished pod has logs to read. */
  readonly podCounts: readonly string[];
  /**
   * The counts of the kind's status that say it has pods a forward can reach: pods that exist and are not finished, which is what the forwarder needs to find a running one (it takes none that does not run). A count that is zero is left
   * out of the status by the API, so an absent one is zero. A Job's finished pods (`succeeded`, `failed`) are in its `podCounts` and not here.
   */
  readonly running: readonly string[];
  /** The kind's reader of its Pod template (`KindDetail.podTemplate`). It is the one the Containers tab reads with, which keeps what it read for each record, so that the template of a record is read once. */
  readonly template: (host: HostRecord) => TemplateSubject;
};

const NO_PORTS: readonly DeclaredPort[] = [];

const none = (): void => undefined;

/** The reason a forward of one workload cannot start, or nothing when it can: the first of the reasons in the order the person can act on them. */
function whyNot(kind: string, panel: PanelHostV1 | undefined, record: HostRecord | undefined, declared: readonly DeclaredPort[], running: readonly string[]): string | undefined {
  if (panel?.ports === undefined) {
    return NO_FORWARDING;
  }

  if (record === undefined) {
    return needsCurrent(kind);
  }

  if (!workloadSelects(record)) {
    return `This ${kind} has no selector labels to find its pods.`;
  }

  if (declared.length === 0) {
    return `This ${kind} declares no TCP port to forward.`;
  }

  return hasPods(record, running) ? undefined : `This ${kind} has no running pods to forward to.`;
}

function useWorkloadSessions({ kind, primaryLogs, podCounts, running, template }: WorkloadSessionOptions, { panel, record, name, plugin, namespace, scope, route }: KindSessionInput): KindSessions {
  const found = kind();
  const spec = record === undefined ? undefined : template(record).spec;
  const declared = spec === undefined ? NO_PORTS : tcpPortsOf(spec);
  const reason = whyNot(found.kind, panel, record, declared, running);
  const forward = useForward({ plugin, panel, record, name, resourceKey: found.type, declared: reason === undefined ? declared : NO_PORTS, grouped: (spec?.containers?.length ?? 0) > 1, resourceData: forwardBody });
  const logs = workloadLogsCommand({ panel, record, name, plugin, namespace: namespace ?? '', scope, route, kind: found, podCounts });
  return {
    commands: {
      ...(primaryLogs ? { primary: logs } : { secondary: [logs] }),
      menu: reason === undefined ? forward.entries : [{ id: 'forward-port', label: 'Forward port…', onSelect: none, disabled: reason }],
    },
    operation: forward.operation,
    dialog: forward.dialog,
  };
}

/** Build the owning workload view's session hook. */
export function workloadSessions(options: WorkloadSessionOptions): (input: KindSessionInput) => KindSessions {
  return function useSessions(input) {
    return useWorkloadSessions(options, input);
  };
}
