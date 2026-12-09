import type { HostRecord } from '@omniviewdev/runtime/ui/v1';

import type { PanelHostV1 } from '../contract/v1';
import type { KindActionsInput, KindPageActions } from '../kinds/definition';
import { hasPods, workloadLogs } from '../logs/workload/command';
import type { WorkloadKind } from '../logs/workload/target';
import type { TemplateSubject } from '../podspec/subject';

import { forwardBody, workloadSelects } from './body';
import { tcpPortsOf, type DeclaredPort } from './ports';
import { needsCurrent, NO_FORWARDING, useForward } from './useForward';

// The page of a workload that makes Pods (a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet, a Job): the commands that do something, which are Logs (`../logs/workload/command.ts`) and Forward port. Forward port is the overflow menu's
// `forward-port` item (the layout of each kind has it, `KindCommands.menu`), and what pressing it does is `kubectl port-forward deployment/...`: the host's workload forwarder finds the Pods the workload's selector selects, takes a running one (a ready
// one first, then the newest) and forwards a port to it. The port is a container port of the Pod and is used as it is: so the ports offered are the TCP ports the workload's Pod template declares in its regular containers, which is what its Pods
// declare, and the request carries the part of the record the forwarder reads (`./body.ts`: it takes the Pods from the selector in the body, which the reference does not carry).
//
// What it cannot do it says why, in the item itself (the Menu's tip), in the order the person can act on: the host has no forwarding of ports, the page has no current record of the workload, the workload has no selector that finds Pods by labels (the
// forwarder refuses a `matchExpressions` selector), its template declares no TCP port, and it has no pod that runs now.

/** What a kind of workload says to make its page's commands: its own definition, and what of its status and its Pod template the commands read. */
export type WorkloadActionsOptions = {
  /** The kind's own definition, as a function: it is read when the page asks for its commands, because `workloadActions` is called inside the literal of that same definition, where the definition does not exist yet. */
  readonly kind: () => WorkloadKind;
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

function useWorkloadActions({ kind, podCounts, running, template }: WorkloadActionsOptions, input: KindActionsInput): KindPageActions {
  const { panel, record, name } = input;
  const found = kind();
  const spec = record === undefined ? undefined : template(record).spec;
  const declared = spec === undefined ? NO_PORTS : tcpPortsOf(spec);
  const reason = whyNot(found.kind, panel, record, declared, running);
  const forward = useForward({ panel, record, name, resourceKey: found.type, declared: reason === undefined ? declared : NO_PORTS, grouped: (spec?.containers?.length ?? 0) > 1, resourceData: forwardBody });
  const { actions } = workloadLogs(found, podCounts, input);
  return {
    actions,
    menu: { 'forward-port': reason === undefined ? forward.entries : [{ id: 'forward-port', label: 'Forward port…', onSelect: none, disabled: reason }] },
    ...(forward.operation === undefined ? {} : { operation: forward.operation }),
  };
}

/**
 * The hook of the commands that do something, for the page of a kind of workload (`KindDetail.useActions`): Logs, and the entries of Forward port in the overflow menu's item for it. A kind says it with its own definition, the counts of its status
 * that are its pods and the ones a forward can reach, and the reader of its Pod template: `useActions: workloadActions({ kind: () => deploymentDefinition, podCounts: ['replicas'], running: ['replicas'], template })`.
 */
export function workloadActions(options: WorkloadActionsOptions): (input: KindActionsInput) => KindPageActions {
  // A hook, by its name, so that the page's hooks are the same for the life of the page and the rules of hooks hold for what it calls.
  return function useActions(input) {
    return useWorkloadActions(options, input);
  };
}
