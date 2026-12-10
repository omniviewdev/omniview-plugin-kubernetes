import { useConnectionReadiness, useResourceTypes, type ResourceType } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useMemo } from 'react';

import { useChosenConnection } from '../connection';
import type { ContextV1, SidebarNodeV1 } from '../contract/v1';
import { KINDS } from '../kinds';
import type { KindState } from '../kinds/state';

export const DISCOVERED_RESOURCES = 'discovered-resources';
export const DISCOVERED_INSTANCES = 'discovered-instances';
export const DISCOVERED_RESOURCE = 'discovered-resource';
export const DISCOVERY_NODE = { id: DISCOVERED_RESOURCES, label: 'Discovered resources', icon: 'boxes', keywords: ['CRDs'] } as const satisfies SidebarNodeV1;

const registered = new Set(KINDS.map((kind) => kind.type));
const MODEL = 'kubernetes.model.v1/';

/** The catalog's native model identifies a browseable Kubernetes resource, not an auxiliary type. */
export function isDiscoveredType(type: ResourceType): type is ResourceType & { modelRepresentation: string } {
  return type.modelRepresentation?.startsWith(MODEL) === true && !registered.has(type.type) &&
    type.capabilities.some(({ operation }) => operation === 'enumerate');
}

export function discoveredAPIVersion(type: { modelRepresentation: string }): string {
  return type.modelRepresentation.slice(MODEL.length);
}

export function discoveryErrorMessage(state: KindState, denied: string): string | undefined {
  switch (state.kind) {
    case 'denied': return denied;
    case 'needs-sign-in': return 'The connection needs you to sign in.';
    case 'unreachable': return 'The cluster did not answer.';
    case 'not-found': return 'This connection no longer exists.';
    case 'unsupported': return 'This cluster does not serve this resource.';
    case 'failed': return state.message ?? 'The resource could not be read.';
    default: return undefined;
  }
}

export function useDiscoveryCatalog({ plugin, route }: ContextV1) {
  const connection = useChosenConnection(plugin, route.connection);
  const exact = connection.unambiguous && connection.chosen?.id === route.connection;
  const connectionID = exact ? route.connection : undefined;
  const access = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  const readiness = useConnectionReadiness({ pluginID: plugin, connectionID: access.connection, enabled: connectionID !== undefined });
  const { resourceTypes } = useResourceTypes({ pluginID: plugin, route: access, enabled: connectionID !== undefined });
  const { connect } = readiness;
  const phase = connectionID !== undefined ? readiness.phase : connection.pending ? 'checking' : 'not-found';
  const connectionError = phase === 'forbidden' ? readiness.message || 'You do not have permission to start this connection.' :
    phase === 'unauthorized' ? readiness.message || 'The connection needs you to sign in.' :
    phase === 'error' ? readiness.message || 'The cluster did not answer.' : undefined;
  useEffect(() => {
    if (phase === 'disconnected') void connect();
  }, [phase, connect]);
  const types = phase === 'connected' && !resourceTypes.error ? resourceTypes.data : undefined;
  const selected = types?.find(({ type }) => type === route.params.type);
  return { connection, connectionID, access, readiness, phase, connectionError, resourceTypes, types, served: selected !== undefined && isDiscoveredType(selected) ? selected : undefined };
}
