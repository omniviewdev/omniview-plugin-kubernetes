import type { LinkTarget } from '@omniviewdev/kit';
import { useSignalEvents, type SignalEventRow, type SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { detailTarget, KINDS } from '../kinds';
import { namespacesOf, type NamespaceScope } from '../sidebar/scope';

// The recent warnings of the cluster, as the plugin's `warnings` signal reads them: the server selects them, they are live, and only the newest few are on the page. A row of the host's events carries the name of its object and no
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
  readonly rows: readonly WarningRow[];
  /** How many there are, when all of them were read. */
  readonly count: number | undefined;
  /** What is said beside the rows, or in place of them: that there are none, or that they are not known, and why. */
  readonly note: string | undefined;
  /** The list of the cluster's Events, when the plugin has one. */
  readonly all: LinkTarget | undefined;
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

function rowOf(event: SignalEventRow): WarningRow {
  const object = about(event);
  const times = event.count !== undefined && event.count > 1 ? ` \u00b7 ${event.count.toLocaleString('en-US')} times` : '';
  return {
    id: event.id,
    title: `${`${event.reason} \u00b7 ${object.kind} ${object.name}`.slice(0, TITLE)}${times}`,
    detail: (object.namespace === '' ? event.message : `${object.namespace} \u00b7 ${event.message}`).slice(0, DETAIL),
    at: event.at,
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
  const chosen = new Set(scope === undefined ? [] : namespacesOf(scope));
  const events = chosen.size === 0
    ? read.events
    : read.events.filter((event) => {
        const { namespace } = about(event);
        return namespace === '' || chosen.has(namespace);
      });
  const { phase, error, incomplete, refresh } = read;
  const list = KINDS.find((kind) => kind.type === 'k8s:/events');
  return {
    all: list === undefined ? undefined : { page: list.page },
    rows: events.slice(0, WARNINGS_SHOWN).map(rowOf),
    count: phase === 'ready' && !incomplete && events.length > 0 ? events.length : undefined,
    note: noteOf(read, events.length === 0),
    // A refusal is the same however often it is asked.
    retry: (phase === 'error' && error?.code !== 'FORBIDDEN') || phase === 'ended' ? refresh : undefined,
  };
}

export function useRecentWarnings(pluginID: string, connectionID: string | undefined, enabled: boolean, scope: NamespaceScope | undefined): Warnings {
  const read = useSignalEvents({ subject: { pluginId: pluginID, route: { connection: connectionID ?? '' } }, signal: 'warnings', enabled });
  return useMemo(() => warningsOf(read, scope), [read, scope]);
}
