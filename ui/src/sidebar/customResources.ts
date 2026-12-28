import type { SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey, type ResourceType } from '@omniviewdev/runtime/ui/v2';

import { certificateDefinition } from '../kinds/certificates/certificate';
import { certificateRequestDefinition } from '../kinds/certificates/definitions';
import { GENERIC_TILE, PROVIDER } from '../kinds/definition';

/** The word the backend puts on a type outside the built-in API groups (`Presentation.Group`): only the backend says which those are. */
const CUSTOM_RESOURCES = 'custom-resources';

/** The host's list of one type of the catalog. The plugin draws no page of its own for a custom resource, but for cert-manager's certificates and their requests. */
const SCHEMA_LIST_PAGE = 'omniview.schema';

/** The list pages the plugin draws itself, by type. */
const OWN_PAGES: ReadonlyMap<string, string> = new Map([certificateDefinition, certificateRequestDefinition].map(({ type, page }) => [type, page]));

/** The sidebar's Custom resources group: the types of the connection's catalog that are custom resources and can be listed, by API group. Nothing while there are none. */
export function customResources(types: readonly ResourceType[] | undefined): SidebarNodeV1 | undefined {
  const groups = new Map<string, SidebarNodeV1[]>();
  for (const { type, displayName, presentation, capabilities } of types ?? []) {
    if (presentation?.group !== CUSTOM_RESOURCES || !capabilities.some(({ operation }) => operation === 'enumerate')) continue;
    // A type is keyed `k8s:<API group>/<resource>`.
    const group = type.slice(type.indexOf(':') + 1, type.indexOf('/'));
    let entries = groups.get(group);
    if (!entries) {
      entries = [];
      groups.set(group, entries);
    }
    entries.push({
      id: `custom:${type}`,
      ...(OWN_PAGES.has(type) ? { page: OWN_PAGES.get(type)! } : { page: SCHEMA_LIST_PAGE, params: { type } }),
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
  return { id: CUSTOM_RESOURCES, label: 'Custom resources', icon: 'blocks', children };
}
