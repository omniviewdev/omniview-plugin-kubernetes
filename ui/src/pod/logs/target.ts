import type { LogSourceSelectionV1, LogTargetV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, LogSession, LogSessionOpenRequest } from '@omniviewdev/runtime/ui/v2';

import { PROVIDER } from '../../kinds/definition';
import { podDefinition } from '../../kinds/pods/definition';
import { openLogs } from '../../logs/session';
import type { ContainerKind } from '../../podspec/containers';
import { containerVisualKey } from '../../podspec/visual';

// What the plugin hands the host to open the logs of one Pod: a target descriptor (the panel handle's `LogTargetV1`, owner decision A20) and nothing else. The host owns the tab, the card, the
// words of the state and the lifecycle of the session; the plugin says what is read and how to start reading it. The descriptor is plain data and one function, so a registry and a picker can later
// list the very same descriptors (one per Pod, by `id`) and call the same `open` without a change here.
//
// A Pod is a resource of the session API whose sources are its containers (init, regular and debug), and the session opened on it follows ALL of them: a first opening has no selection, which is the default one, and
// the backend marks every container of a Pod as default. Unless the target is made for one container, none is chosen here: a choice belongs to the viewer's own controls (the strip and the picker of the sources, which the host
// draws from what the session says of them), and a record that names the Pod is all the plugin needs to hand over. A container is chosen only by the Logs command's own menu (`./command.ts`), and then the session is the Pod's, opened
// with a selection of that container alone, and its descriptor's id and title say which. The session costs the Pod a list and a watch at open (so that a container that restarts is followed): the backend's, not this file's.

/**
 * What names a Pod's session: the connection, the namespace and the Pod, so it is the same each time that Pod is read and differs for any other; and, for a session of one container of it, that container as one part more, so the
 * host (which shows a session that is starting or running and does not open it again) tells it from the Pod's own and from the other containers'. Each part is encoded, because the connection of a cloud cluster holds slashes
 * (`arn:aws:eks:eu-west-1:1:cluster/prod`) and two Pods must never share an id for being cut at the same place.
 */
export function podLogTargetId(connection: string, namespace: string, name: string, container?: string): string {
  return ['pod', connection, namespace, name, ...(container === undefined ? [] : [container])].map(encodeURIComponent).join('/');
}

/** The selection that reads one container of the Pod and no other: a rule on the `container` dimension, which the backend declares for the sources of a Pod, whatever the default of the session is (an init container that has finished is not in it). */
const pinned = (container: string): LogSourceSelectionV1 => ({ rules: [{ where: [{ key: 'container', values: [container] }] }], include: [], exclude: [] });

/**
 * What a source of a Pod's session is drawn as in the strip and the picker of the sources (never in a line of the log): the part of the Pod its container is, `res:<the Pod>#container/<name>`, so that what the packs and the user's rules
 * say of the Pod's containers is what its sources are drawn as, and the host's plain glyph where they say nothing. `kinds` says what kind each container of the Pod is by its name in the spec, which is its part's category; a container the page
 * does not know (the backend lists one the record has not caught up with) is a regular one. A source with no `container` value is no container of the Pod and has none.
 */
export function podSourceVisual(addressKey: string, kinds: ReadonlyMap<string, ContainerKind> | undefined): NonNullable<LogSessionOpenRequest['sourceVisual']> {
  return ({ labels }) => {
    const container = labels.container;
    return container === undefined || container === '' ? undefined : { visual: containerVisualKey(addressKey, kinds?.get(container) ?? 'regular', container) };
  };
}

/** The lines wanted of an excerpt: the fewest that the host gives a source, and of a container that ended enough to reach the head of a trace. */
const EXCERPT = 50, TRACE = 500;

/** The end of the log of one container, for a page that shows it beside something else. The caller closes the session. `previous`: the container before its restart. */
export function openPodExcerpt({ plugin, record, name, container, previous, follow }: { readonly plugin: string; readonly record: HostRecord; readonly name: string; readonly container: string; readonly previous: boolean; readonly follow: boolean }): LogSession {
  return openLogs({ plugin, key: podDefinition.type, name, record, selection: pinned(container), tail: follow ? EXCERPT : TRACE, follow }, previous ? { previous } : undefined);
}

export type PodLogTargetInputs = {
  /** The id the plugin is installed under, which the host tells a page. */
  readonly plugin: string;
  /** The Pod's record as the host holds it: its body, the reference it was admitted under and the connection it was admitted for are what the session is opened from. */
  readonly record: HostRecord;
  /** The Pod's identity: the namespace and the name its page was asked for. */
  readonly namespace: string;
  readonly name: string;
  /** What the frame calls the connection (the scope lane's own text): the tab's muted qualifier. */
  readonly scope: string;
  /** The page the command was pressed on, which is the Pod's own: the link of the card goes back to it as it was opened. */
  readonly route: RouteV1;
  /** One container to read alone, by its name in the spec (a regular, an init or a debug container). Absent: every container of the Pod. */
  readonly container?: string | undefined;
  /** What kind each container of the Pod is, by its name in the spec: what the sources of the session are keyed as parts of the Pod by. Absent: every container is a regular one. */
  readonly kinds?: ReadonlyMap<string, ContainerKind> | undefined;
};

/**
 * The descriptor of the logs of a Pod. Opening it starts nothing: `open` is the host's to call once, when it makes the session, and again when it reopens it with other options (the reader changed Since or
 * Previous); it opens the runtime's session for the Pod and hands it over as it is.
 */
export function podLogTarget({ plugin, record, namespace, name, scope, route, container, kinds }: PodLogTargetInputs): LogTargetV1 {
  return {
    id: podLogTargetId(record.route.connection, namespace, name, container),
    // What tells sessions apart goes last: the shell cuts a long title at its head and keeps its tail whole (`orders-api/app`).
    title: container === undefined ? name : `${name}/${container}`,
    scope,
    resource: {
      label: `Pod ${name}`,
      kind: podDefinition.kind,
      icon: podDefinition.tile.icon,
      addressKey: record.addressKey,
      type: { provider: PROVIDER, type: podDefinition.type },
      // The Pod's page as it was opened: its connection when the route named one and none when it did not, so a link finds the tab that is open and does not open a twin of it.
      route: { page: route.page, connection: route.connection, params: { namespace, name } },
    },
    open: (options) => openLogs({ plugin, key: podDefinition.type, name, record, sourceVisual: podSourceVisual(record.addressKey, kinds), ...(container === undefined ? {} : { selection: pinned(container) }) }, options),
  };
}
