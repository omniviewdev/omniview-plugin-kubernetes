import type { DetailPageDefinition, DetailPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { eventsTab } from '../events/tab';
import { typeKeyOf } from '../kinds/definition';
import { EDITOR_TAB } from '../kinds/detail/editor/useDetailEditor';
import { podDefinition } from '../kinds/pods/definition';
import { usePrefetchObject } from '../kinds/prefetch';
import { CONTAINERS_TAB } from '../podspec/tab/view';
import { workloadPermissionsTab } from '../rbac/workloadTab';

import { usePodPage } from './usePodPage';

/**
 * What the host draws of a Pod's page before it has read anything (the contribution contract's detail page): the kind and its tile, how a route names a Pod (its name, qualified
 * by its namespace when two tabs would read alike), the list it is read from (the crumb above it, and the sidebar entry that stays selected), the page's tabs and the tab points it places (`pod-tabs`, said
 * ahead of the data by the Pod's definition, which is also what lets a row of the Pods list open one of them).
 */
export const podPageDefinition = {
  kind: 'Pod',
  tile: { icon: 'box', tone: 'blue', type: typeKeyOf(podDefinition) },
  identity: { name: 'name', facets: ['namespace'] },
  list: { page: 'pods', label: 'Pods' },
  tabs: [{ id: 'overview', label: 'Overview' }, CONTAINERS_TAB, workloadPermissionsTab.tab, eventsTab.tab, EDITOR_TAB],
  tabPoints: podDefinition.detail.tabPoints,
} satisfies DetailPageDefinition;

// The Pod page as the plugin contributes it (`contributionV1.pages`): its definition, which the host's detail page draws, its one data hook and the read of its object ahead of it. `satisfies` is where the page's types
// meet the contract's.
export const podPage = { kind: 'detail', resourceType: typeKeyOf(podDefinition), definition: podPageDefinition, usePage: usePodPage, usePrefetch: (context) => { usePrefetchObject(podDefinition, context); } } satisfies DetailPageV1;
