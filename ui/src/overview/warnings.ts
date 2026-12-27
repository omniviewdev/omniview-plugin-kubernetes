import type { LinkTarget } from '@omniviewdev/kit';
import { useResolvedResourceTarget, useSignalEvents, type SignalEventRow, type SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { followed } from '../events/state';
import { detailTarget, KINDS } from '../kinds';
import { namespaceDefinition } from '../kinds/namespaces/definition';
import { namespacesOf, type NamespaceScope } from '../sidebar/scope';

// The recent warnings of the cluster, as the plugin's `warnings` signal reads them: the server selects them, and they are live. The page has one row for each object that was warned about, its newest warning, for the newest few
// objects: one object that keeps failing does not fill the section. A row of the host's events carries the name of its object and no
// more, so the backend writes the object in the row's id (`pkg/plugin/signals/events.go`, `warningID`): the event's id, then the object's apiVersion, kind, namespace and name, one a line.

export const WARNINGS_SHOWN = 10;

/** The most of a source's text that a row holds. */
const TITLE = 200;
const DETAIL = 500;

export type WarningRow = {
  /** The object: one row stands for it, whatever its newest warning is. */
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  /** When it last happened. */
  readonly at: number;
  /** The page of the object, when the plugin has one for its kind. */
  readonly to: LinkTarget | undefined;
};

export type Warnings = {
  /** The section's heading, which says that the warnings are not followed where there are rows: a note under ten rows is out of sight. */
  readonly title: string;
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

/** What is known of one object: its newest warning, and how many warnings it has beside that one. */
type Warned = { readonly newest: SignalEventRow; others: number };

/** The newest objects of `events` (newest first) that are in a chosen namespace or in none, or with `only` those objects; one pass, which holds no more than the objects it shows. */
function warnedOf(events: readonly SignalEventRow[], chosen: ReadonlySet<string>, only: ReadonlySet<string> | undefined): ReadonlyMap<string, Warned> {
  const objects = new Map<string, Warned>();
  for (const event of events) {
    // The object is what follows the event's own id.
    const object = event.id.slice(event.id.indexOf('\n') + 1);
    const held = objects.get(object);
    if (held !== undefined) {
      held.others += 1;
    } else if (only === undefined ? objects.size < WARNINGS_SHOWN : only.has(object)) {
      const { namespace } = chosen.size === 0 ? { namespace: '' } : about(event);
      if (namespace === '' || chosen.has(namespace)) {
        objects.set(object, { newest: event, others: 0 });
      }
    }
  }

  return objects;
}

function rowOf(id: string, { newest, others }: Warned): WarningRow {
  const object = about(newest);
  // The newest warning's own count: it stands beside that warning's reason.
  const often = newest.count !== undefined && newest.count > 1 ? ` \u00b7 ${newest.count.toLocaleString('en-US')} times` : '';
  // Before the message, which is cut where the row ends.
  const more = others === 0 ? '' : `+ ${others.toLocaleString('en-US')} other ${others === 1 ? 'warning' : 'warnings'}`;
  return {
    id,
    title: `${`${newest.reason} \u00b7 ${object.kind} ${object.name}`.slice(0, TITLE)}${often}`,
    detail: [object.namespace, more, newest.message].filter((part) => part !== '').join(' \u00b7 ').slice(0, DETAIL),
    at: newest.at,
    to: targetOf(object),
  };
}

/** What is said of a cluster whose events were read and hold no warning. */
export const NO_WARNINGS = 'No warnings.';

function noteOf({ phase, error, incomplete }: SignalEvents, stopped: boolean, none: boolean, asked: 'cluster' | 'namespace'): string | undefined {
  if (phase === 'error') {
    return error?.code === 'FORBIDDEN' ? `You do not have permission to read the events of this ${asked}.` : 'Warnings could not be read.';
  }

  // Of rows that are there, the heading says it (`warningsOf`).
  if (stopped && none) {
    return 'Warnings are not being followed. Trying again.';
  }

  if (incomplete) {
    return 'Not all events were read.';
  }

  if (phase === 'ended') {
    return 'New warnings are no longer followed.';
  }

  if (phase !== 'ready') {
    return none ? 'Loading warnings.' : undefined;
  }

  return none ? NO_WARNINGS : undefined;
}

/**
 * What the Overview says of the warnings, in the namespaces chosen; an object that lives in no namespace (a Node) is the cluster's. `held` are the rows as they stood when the person came onto them: they keep their places, each
 * with the newest of its object, and what is new waits.
 */
export function warningsOf(read: SignalEvents, scope: NamespaceScope | undefined, held?: readonly WarningRow[]): Warnings {
  const chosen = new Set(scope === undefined ? [] : namespacesOf(scope));
  const { events, stopped } = followed(read.events);
  const { phase, error, refresh } = read;
  // Nothing is held where nothing is shown, and nothing of a read that ended in an error: what may no longer be read is not kept.
  const kept = held === undefined || held.length === 0 || phase === 'error' ? undefined : held;
  const latest = new Map(Array.from(warnedOf(events, chosen, kept && new Set(kept.map((row) => row.id))), ([id, warned]) => [id, rowOf(id, warned)]));
  const rows = kept === undefined ? [...latest.values()] : kept.map((row) => latest.get(row.id) ?? row);
  return {
    title: stopped && rows.length > 0 ? 'Recent warnings \u00b7 not followed, trying again' : 'Recent warnings',
    rows,
    note: noteOf(read, stopped, rows.length === 0, chosen.size === 1 ? 'namespace' : 'cluster'),
    // A refusal is the same however often it is asked.
    retry: (phase === 'error' && error?.code !== 'FORBIDDEN') || phase === 'ended' ? refresh : undefined,
  };
}

/**
 * The warnings of the connection, or of the one namespace chosen, which a person whose rights are in it may read; and `hold`, which the page calls as the person comes onto the rows and leaves them.
 */
export function useRecentWarnings(pluginID: string, connectionID: string | undefined, connected: boolean, scope: NamespaceScope | undefined): Warnings & { readonly hold: (on: boolean) => void } {
  const namespaces = scope === undefined ? [] : namespacesOf(scope);
  const one = namespaces.length === 1 ? namespaces[0] : undefined;
  const route = { connection: connectionID ?? '' };
  // The namespace as the host names it: its type is resolved from the catalog, which asks nothing of the person's rights in the cluster.
  const target = useResolvedResourceTarget({ pluginID, route, type: namespaceDefinition.type, enabled: connected && one !== undefined });
  const admitted = target.data?.target;
  const reference = one === undefined || admitted === undefined ? undefined
    : { address: { provider: admitted.provider, authority: admitted.authority, type: namespaceDefinition.type, scope: [], id: one } };
  const read = useSignalEvents({
    subject: { pluginId: pluginID, route, ...(reference && { reference }) },
    signal: 'warnings',
    enabled: connected && (one === undefined || reference !== undefined),
  });
  const key = JSON.stringify([connectionID, namespaces]);
  const [holding, setHolding] = useState<{ readonly key: string; readonly rows: readonly WarningRow[] } | undefined>(undefined);
  const held = holding?.key === key ? holding.rows : undefined;
  const warnings = useMemo(() => warningsOf(read, scope, held), [read, scope, held]);
  // What first comes while the person is on an empty card is held from then on.
  if (held?.length === 0 && warnings.rows.length > 0) {
    setHolding({ key, rows: warnings.rows });
  }

  const failed = one !== undefined && target.error !== null && target.error !== undefined;
  return {
    ...warnings,
    ...(failed ? { note: 'Warnings could not be read.', retry: () => void target.refetch() } : {}),
    hold: (on: boolean) => { setHolding(on ? { key, rows: warnings.rows } : undefined); },
  };
}
