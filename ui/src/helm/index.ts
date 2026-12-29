// Helm releases as a part of the plugin: their pages, their entries in the sidebar and the way to one of them.
// This is the only file that the rest of the plugin imports, and `host.ts` is the only one that imports from it.

export { reviewTarget } from './fleet/links';
export { helmPages, type ObjectGlyph, type ObjectTarget } from './contribution';
export { helmPane, isPluginPage, useHasPane, useOpenRelease } from './pane';
export { RELEASE_TYPE, releaseTarget, releasesNamed } from './releases';
export { HELM_GROUP, helmGroup, useHelm } from './sidebar';
// How this plugin asks itself, reads an answer and marks what it does not tell. The page of Kustomize does the same.
export { count, each, members, textOf, texts, type Fields } from './fields';
export { ask as askPlugin } from './sources/ask';
export type { Subject } from './operate';
export { useNow } from './source';
export { Marks, Masked, Unknown } from './views/parts';
export { Kind } from './views/refs';
export { age } from './views/words';
