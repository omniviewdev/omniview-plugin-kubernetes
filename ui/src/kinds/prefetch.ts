import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { useChosenConnection } from '../connection';
import { ALL_NAMESPACES, scopeKey } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';
import { useTypeCounts } from '../sidebar/useTypeCounts';

import type { KindDefinition, KindRow } from './definition';
import { useKindObjectSource } from './detail/useKindObject';
import { useKindSource } from './useKindRows';
import { wideAttemptOf, wideRefused } from './wideRefusals';

// What a page reads ahead of being opened (the contract's `usePrefetch`): the host mounts these in a slot that draws nothing while a person shows intent to open a page, and drops them whenever it likes. They call the
// SAME read chains the pages call (`useKindSource`, `useKindObjectSource`), with the same arguments the pages give them, so the catalog, the target and the source view that a click then finds are the ones that were read, by
// construction and not by a copy of their keys. A prefetch is read-only: those chains never connect, record an open or publish a count, and nothing here does either.

/**
 * How many objects a kind may have before it is not read ahead: above it the collection is a read of megabytes, spent on a person who has not asked for it yet, and only the target (a call that costs nothing to the cluster) is
 * resolved. A kind whose number is not known is read: the first page is a read of 256 objects, and the collection streams in batches. Plugin policy, not the host's.
 */
export const PREFETCH_MAX_OBJECTS = 2_000;

/**
 * The list of a kind, read ahead: its readiness, catalog, target and the binding of its collection, as `useKindRows` reads them for the same connection and namespaces; of a kind the sidebar knows to be large, the target alone; and nothing of a
 * choice above the cap whose read of every namespace the cluster has refused to the person (`wideRefusals.ts`): that read would be refused again on every hover.
 */
export function usePrefetchKind(kind: Pick<KindDefinition<KindRow>, 'type' | 'namespaced' | 'reads'>, { plugin, route, scope: selection }: ContextV1, counted: readonly string[]): void {
  const chosen = useChosenConnection(plugin, route.connection).chosen?.id;
  const narrowed = useNamespaceScope(selection);
  const scope = narrowed ?? ALL_NAMESPACES;
  const refused = chosen !== undefined && wideRefused(wideAttemptOf(plugin, chosen, kind.type, scopeKey(scope)));
  const connectionID = refused ? undefined : chosen;
  const known = useTypeCounts({ plugin, connection: connectionID, types: counted, scope })?.rows.find(({ type }) => type === kind.type)?.count;
  useKindSource(kind, { pluginID: plugin, connectionID, scope: narrowed, targetOnly: known !== undefined && known > PREFETCH_MAX_OBJECTS });
}

/** The page of one object of a kind, read ahead: its readiness, catalog, target and the object's own source view, as `useKindObject` reads them for the route. */
export function usePrefetchObject(kind: Parameters<typeof useKindObjectSource>[0], { plugin, route }: ContextV1): void {
  const inNamespace = kind.detail.identity.length === 2;
  const connectionID = useChosenConnection(plugin, route.connection, 'none').chosen?.id;
  useKindObjectSource(kind, {
    pluginID: plugin,
    connectionID,
    namespace: inNamespace ? (route.params.namespace ?? '') : undefined,
    name: route.params.name ?? '',
  });
}
