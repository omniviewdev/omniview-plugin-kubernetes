import type { LinkTarget } from '@omniviewdev/kit';
import { useSignalEvents, type SignalEventRow, type SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { detailTarget, KINDS } from '../kinds';
import { namespacesOf, type NamespaceScope } from '../sidebar/scope';

// The recent warnings of the cluster, as the plugin's `warnings` signal reads them: the server selects them, and they are live. The page has one row for each object that was warned about, its newest warning, for the newest few
// objects: one object that keeps failing does not fill the section. A row of the host's events carries the name of its object and no
// more, so the backend writes the object in the row's id (`pkg/plugin/signals/events.go`, `warningID`): the event's id, then the object's apiVersion, kind, namespace and name, one a line.

export const WARNINGS_SHOWN = 10;

/** The most of a source's text that a row holds. */
const TITLE = 200;
const DETAIL = 500;

export type WarningRow = {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  /** When it last happened. */
  readonly at: number;
  /** The page of the object, when the plugin has one for its kind. */
  readonly to: LinkTarget | undefined;
};

export type Warnings = {
  /** The newest objects. No total is said: the host lets go of the rows of the objects that a long session named longest ago, so the number it holds is not the number there are. */
  readonly rows: readonly WarningRow[];
  /** What is said beside the rows, or in place of them: that there are none, or that they are not known, and why. */
  readonly note: string | undefined;
  readonly retry: (() => void) | undefined;
};

const about = ({ id }: SignalEventRow) => {
  const [, apiVersion = '', kind = '', namespace = '', name = ''] = id.split('\n');
  return { apiVersion, kind, namespace, name };
};

/** The page of the object: of the plugin's kind of that name AND of that API group, so that a custom resource is not taken for the kind it is named after. */
function targetOf({ apiVersion, kind, namespace, name }: ReturnType<typeof about>): LinkTarget | undefined {
  const group = apiVersion.slice(0, Math.max(apiVersion.indexOf('/'), 0));
  return KINDS.some((candidate) => candidate.kind === kind && candidate.type.startsWith(`k8s:${group}/`))
    ? detailTarget({ kind, name, namespace: namespace === '' ? undefined : namespace })
    : undefined;
}

/** What is known of one object: its newest warning, how often it was warned about in all, and how many warnings it has beside the newest. */
type Warned = { readonly newest: SignalEventRow; times: number; others: number };

/** The newest objects of `events` (newest first) that are in a chosen namespace or in none; one pass, which holds no more than the objects it shows. */
function warnedOf(events: readonly SignalEventRow[], chosen: ReadonlySet<string>): readonly Warned[] {
  const objects = new Map<string, Warned>();
  for (const event of events) {
    // The object is what follows the event's own id.
    const object = event.id.slice(event.id.indexOf('\n') + 1);
    const times = Math.max(event.count ?? 1, 1);
    const held = objects.get(object);
    if (held !== undefined) {
      held.times += times;
      held.others += 1;
    } else if (objects.size < WARNINGS_SHOWN) {
      const { namespace } = chosen.size === 0 ? { namespace: '' } : about(event);
      if (namespace === '' || chosen.has(namespace)) {
        objects.set(object, { newest: event, times, others: 0 });
      }
    }
  }

  return [...objects.values()];
}

function rowOf({ newest, times, others }: Warned): WarningRow {
  const object = about(newest);
  const often = times > 1 ? ` \u00b7 ${times.toLocaleString('en-US')} times` : '';
  // Before the message, which is cut where the row ends.
  const more = others === 0 ? '' : `+ ${others.toLocaleString('en-US')} other ${others === 1 ? 'warning' : 'warnings'}`;
  return {
    id: newest.id,
    title: `${`${newest.reason} \u00b7 ${object.kind} ${object.name}`.slice(0, TITLE)}${often}`,
    detail: [object.namespace, more, newest.message].filter((part) => part !== '').join(' \u00b7 ').slice(0, DETAIL),
    at: newest.at,
    to: targetOf(object),
  };
}

function noteOf({ phase, error, events, incomplete }: SignalEvents, none: boolean): string | undefined {
  if (phase === 'error') {
    return error?.code === 'FORBIDDEN' ? 'You do not have permission to read the events of this cluster.' : 'Warnings could not be read.';
  }

  if (incomplete) {
    return 'Not all events were read.';
  }

  if (phase === 'ended') {
    return 'New warnings are no longer followed.';
  }

  if (phase !== 'ready') {
    return events.length === 0 ? 'Loading warnings.' : undefined;
  }

  return none ? 'No warnings.' : undefined;
}

/** What the Overview says of the warnings, in the namespaces chosen; an object that lives in no namespace (a Node) is the cluster's, whatever is chosen. */
export function warningsOf(read: SignalEvents, scope: NamespaceScope | undefined): Warnings {
  const rows = warnedOf(read.events, new Set(scope === undefined ? [] : namespacesOf(scope))).map(rowOf);
  const { phase, error, refresh } = read;
  return {
    rows,
    note: noteOf(read, rows.length === 0),
    // A refusal is the same however often it is asked.
    retry: (phase === 'error' && error?.code !== 'FORBIDDEN') || phase === 'ended' ? refresh : undefined,
  };
}

export function useRecentWarnings(pluginID: string, connectionID: string | undefined, enabled: boolean, scope: NamespaceScope | undefined): Warnings {
  const read = useSignalEvents({ subject: { pluginId: pluginID, route: { connection: connectionID ?? '' } }, signal: 'warnings', enabled });
  return useMemo(() => warningsOf(read, scope), [read, scope]);
}
