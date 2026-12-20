import type { SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey, useResourceTypes, type ResourceType } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { GENERIC_TILE, PROVIDER, type KindDetail } from '../kinds/definition';

export const DISCOVERED_PAGE = 'custom-resource';
export const DISCOVERED_GROUP = 'custom-resources';
export const DISCOVERED_TITLE = 'Custom resources';

const BUILT_IN_GROUPS = {
  apps: true, autoscaling: true, batch: true, policy: true, extensions: true,
  'admissionregistration.k8s.io': true, 'apiextensions.k8s.io': true, 'apiregistration.k8s.io': true,
  'authentication.k8s.io': true, 'authorization.k8s.io': true, 'certificates.k8s.io': true,
  'coordination.k8s.io': true, 'discovery.k8s.io': true, 'events.k8s.io': true, 'flowcontrol.apiserver.k8s.io': true,
  'internal.apiserver.k8s.io': true, 'metrics.k8s.io': true, 'networking.k8s.io': true, 'node.k8s.io': true,
  'rbac.authorization.k8s.io': true, 'resource.k8s.io': true, 'scheduling.k8s.io': true,
  'storage.k8s.io': true, 'storagemigration.k8s.io': true,
};

const NATIVE_GROUPED_TYPE = /^k8s:([a-z0-9.-]+)\/[a-z0-9-]+$/u;

/** The group of a native type the plugin displays under Custom resources. */
export function discoveredApiGroup(type: string): string | undefined {
  const group = NATIVE_GROUPED_TYPE.exec(type)?.[1];
  return group !== undefined && !Object.hasOwn(BUILT_IN_GROUPS, group) ? group : undefined;
}

function listedGroup(type: ResourceType): string | undefined {
  const group = discoveredApiGroup(type.type);
  if (group === undefined || !type.capabilities.some(({ operation }) => operation === 'enumerate')) return undefined;
  return type.queryDimensions.some(({ name }) => name === 'name') ? group : undefined;
}

export function isDiscovered(type: ResourceType): boolean {
  return listedGroup(type) !== undefined;
}

export const discoveredListTarget = (type: string) => ({ page: DISCOVERED_PAGE, params: { type } });

export function discoveredDetail(type: string, namespaced: boolean): KindDetail {
  return { ...discoveredListTarget(type), identity: namespaced ? ['namespace', 'name'] : ['name'] };
}

export function discoveredGroup(types: readonly ResourceType[] | undefined): SidebarNodeV1 | undefined {
  if (!types?.length) return undefined;
  const groups = new Map<string, SidebarNodeV1[]>();
  for (const resource of types) {
    const group = listedGroup(resource);
    if (group === undefined) continue;
    let entries = groups.get(group);
    if (!entries) {
      entries = [];
      groups.set(group, entries);
    }
    const { type, displayName } = resource;
    entries.push({
      id: `custom:${type}`,
      ...discoveredListTarget(type),
      label: displayName,
      keywords: [group],
      icon: GENERIC_TILE.icon,
      visual: typeVisualKey(PROVIDER, type),
    });
  }
  if (!groups.size) return undefined;
  const children = Array.from(groups, ([label, entries]) => ({
    id: `custom-group:${label}`,
    label,
    icon: 'layers' as const,
    children: entries.sort((left, right) => left.label.localeCompare(right.label)),
  }));
  children.sort((left, right) => left.label.localeCompare(right.label));
  return { id: DISCOVERED_GROUP, label: DISCOVERED_TITLE, icon: 'blocks', children };
}

/** Observe the same connection catalog used by native lists and sidebar counts. */
export function useDiscoveredCatalog(pluginID: string, connectionID: string | undefined) {
  const route = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  return useResourceTypes({ pluginID, route, enabled: connectionID !== undefined }).resourceTypes;
}
