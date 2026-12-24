import type { CustomPageContextV1, CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { Release, Releases } from './pages';
import { RELEASE_PAGE, RELEASE_VISUAL, RELEASES_PAGE } from './releases';
import type { ObjectRef } from './views/facts';

// Both pages are custom pages: the plugin draws them whole. The host's list page has no place for the totals that are links, for the preview and for what of the namespaces was not read, and its detail page has no way to open one of its own tabs.

/** Where the plugin's own page of an object is, or nothing for a kind that has none. */
export type ObjectTarget = (object: ObjectRef) => { readonly page: string; readonly params: Readonly<Record<string, string>> } | undefined;
/** The key of the glyph that the window has for the kind of an object, or nothing for a kind that the plugin has none for. */
export type ObjectVisual = (object: Pick<ObjectRef, 'group' | 'kind'>) => string | undefined;

/** The pages of the module by their ids. `objectTarget` and `objectVisual` are the plugin's one answer for where the page of an object is and how its kind looks. */
export function helmPages(objectTarget: ObjectTarget, objectVisual: ObjectVisual) {
  const releases: CustomPageV1 = { kind: 'custom', scope: 'connection', title: 'Helm releases', icon: 'package', layout: 'pane', dimensions: ['namespace'], Body: Releases };
  // The host keeps a custom page when only its parameters change. Another release is another page.
  const release: CustomPageV1 = {
    kind: 'custom', scope: 'connection', title: 'Helm release', icon: 'package', layout: 'frame',
    definition: { kind: 'Release', tile: { icon: 'package', tone: 'blue', type: RELEASE_VISUAL }, identity: { name: 'name', facets: ['namespace'] }, list: { page: RELEASES_PAGE, label: 'Helm releases' } },
    Body: ({ context }: { readonly context: CustomPageContextV1 }) => <Release key={`${context.route.params.namespace}/${context.route.params.name}`} context={context} objectTarget={objectTarget} objectVisual={objectVisual} />,
  };
  return { [RELEASES_PAGE]: releases, [RELEASE_PAGE]: release } as const;
}
