import type { LogTargetV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { PROVIDER, type KindDefinition, type KindRow } from '../../kinds/definition';
import { openLogs } from '../session';

// What the plugin hands the host to open the logs of one workload: a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet or a Job. A target descriptor (the panel handle's `LogTargetV1`, owner decision A20) and nothing
// else, the same for the five kinds: the host owns the tab, the card, the words of the state and the lifecycle of the session; the plugin says what is read and how to start reading it. The descriptor is plain data and
// one function, so a registry and a picker can later list the very same descriptors (one per workload, by `id`) and call the same `open` without a change here.
//
// The session is opened on the workload itself, as its own resource: the backend finds the pods it controls and makes a source of each of their containers (the regular ones by default), and the host's strip and picker
// of the sources choose among them. No pod and no container is chosen here.

/** What the five kinds differ by here: the plugin's key for the resource a session is opened on, the Kind as the API spells it, and the kind's tile (its glyph is the resource's in the card). */
export type WorkloadKind = Pick<KindDefinition<KindRow>, 'type' | 'kind' | 'tile'>;

/**
 * What names a workload's session: its kind (the id of its page, `deployment`), the connection, the namespace and the workload, so it is the same each time that workload is read and differs for any other, a
 * Deployment and a StatefulSet of one name included. Each part is encoded, because the connection of a cloud cluster holds slashes (`arn:aws:eks:eu-west-1:1:cluster/prod`) and two workloads must never share an id for being cut at the same place.
 */
export function workloadLogTargetId(kind: string, connection: string, namespace: string, name: string): string {
  return [kind, connection, namespace, name].map(encodeURIComponent).join('/');
}

export type WorkloadLogTargetInputs = {
  /** The id the plugin is installed under, which the host tells a page. */
  readonly plugin: string;
  readonly kind: WorkloadKind;
  /** The workload's record as the host holds it: its body, the reference it was admitted under and the connection it was admitted for are what the session is opened from. */
  readonly record: HostRecord;
  /** The workload's identity: the namespace and the name its page was asked for. */
  readonly namespace: string;
  readonly name: string;
  /** What the frame calls the connection (the scope lane's own text): the tab's muted qualifier. */
  readonly scope: string;
  /** The page the command was pressed on, which is the workload's own: the link of the card goes back to it as it was opened, and its id names the kind. */
  readonly route: RouteV1;
};

/**
 * The descriptor of the logs of a workload. Opening it starts nothing: `open` is the host's to call once, when it makes the session, and again when it reopens it with other options (the reader changed Since or
 * Previous); it opens the runtime's session for the workload and hands it over as it is.
 */
export function workloadLogTarget({ plugin, kind, record, namespace, name, scope, route }: WorkloadLogTargetInputs): LogTargetV1 {
  return {
    id: workloadLogTargetId(route.page, record.route.connection, namespace, name),
    title: name,
    scope,
    resource: {
      label: `${kind.kind} ${name}`,
      kind: kind.kind,
      icon: kind.tile.icon,
      addressKey: record.addressKey,
      type: { provider: PROVIDER, type: kind.type },
      // The workload's page as it was opened: its connection when the route named one and none when it did not, so a link finds the tab that is open and does not open a twin of it.
      route: { page: route.page, connection: route.connection, params: { namespace, name } },
    },
    open: (options) => openLogs({ plugin, key: kind.type, name, record }, options),
  };
}
