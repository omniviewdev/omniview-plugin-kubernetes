import type { CustomPageContextV1, CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { ReactNode } from 'react';

import { RecoveryReview, RollbackReview, Rollout, Uninstall } from './changePages';
import { chartPages } from './charts';
import { fleetPages } from './fleet/pages';
import type { PodEvidenceOptions, PodEvidenceRead, ObjectTaskProps, SecretKeysProps } from './host';
import { Install } from './installPage';
import { Release, Releases, type ReleaseProps } from './pages';
import { COPY_PAGE, INSTALL_PAGE, RECOVERY_PAGE, RELEASE_PAGE, RELEASE_VISUAL, RELEASES_PAGE, ROLLBACK_PAGE, RUN_PAGE, UNINSTALL_PAGE, UPGRADE_PAGE } from './releases';
import { SOURCES_PAGE } from './sources/facts';
import { Sources } from './sources/page';
import { Upgrade } from './upgradePage';
import { usePageConnection } from './useRelease';
import type { ObjectGlyph, ObjectRef } from './views/facts';

export type { ObjectGlyph };

// Both pages are custom pages: the plugin draws them whole. The host's list page has no place for the totals that are links, for the preview and for what of the namespaces was not read, and its detail page has no way to open one of its own tabs.

/** Where the plugin's own page of an object is, or nothing for a kind that has none. */
export type ObjectTarget = (object: ObjectRef) => { readonly page: string; readonly params?: Readonly<Record<string, string>> } | undefined;
/** The key of the look of one object in a namespace: the logo of what it runs. Nothing for a kind that nothing tells of. */
export type ObjectLogo = (object: Pick<ObjectRef, 'group' | 'kind'>, one: { readonly authority: string; readonly namespace: string; readonly name: string }) => string | undefined;
/** Whether objects of a kind lie in a namespace, where that is known. */
export type IsNamespaced = (kind: Pick<ObjectRef, 'group' | 'kind'>) => boolean | undefined;
/** The links and looks of the objects of the cluster `connection`. */
export type ObjectsHook = (plugin: string, connection: string | undefined) => { readonly objectTarget: ObjectTarget; readonly objectGlyph: ObjectGlyph; readonly objectLogo: ObjectLogo; readonly isNamespaced: IsNamespaced };
/** Reads what one Pod says of itself, the end of a log and its warnings, for as long as it is drawn. */
export type PodReader = (props: PodEvidenceOptions & { readonly draw: (read: PodEvidenceRead) => ReactNode }) => ReactNode;

/** Does one press on an object, the Logs or the restart of a workload or the forward of a port, for as long as it is drawn. */
export type ObjectTasks = (props: ObjectTaskProps) => ReactNode;
/** The keys of a Secret, which a press reveals or copies as on its own page. */
export type SecretReader = (props: SecretKeysProps) => ReactNode;

/** What a page is about, by these of its parameters. */
const keyOf = ({ route: { params } }: CustomPageContextV1, ...names: readonly string[]) => JSON.stringify(names.map(name => params[name] ?? ''));

/** The pages of the module by their ids. `useObjects` is the plugin's one answer for where the page of an object is and how its kind looks. */
export function helmPages(useObjects: ObjectsHook, PodEvidence: PodReader, ObjectTask: ObjectTasks, SecretKeys: SecretReader) {
  // Those of the cluster that the page reads.
  const useConnected = (context: CustomPageContextV1) => useObjects(context.plugin, usePageConnection(context).id);
  const releases: CustomPageV1 = { kind: 'custom', scope: 'connection', title: 'Helm releases', icon: 'package', layout: 'pane', dimensions: ['namespace'], Body: function ReleasesBody({ context }: { readonly context: CustomPageContextV1 }) { return <Releases context={context} {...useConnected(context)} />; } };
  // The host keeps a custom page when only its parameters change. Another release is another page.
  const release: CustomPageV1 = {
    kind: 'custom', scope: 'connection', title: 'Helm release', icon: 'package', layout: 'frame',
    definition: { kind: 'Release', tile: { icon: 'package', tone: 'blue', type: RELEASE_VISUAL }, identity: { name: 'name', facets: ['namespace'] }, list: { page: RELEASES_PAGE, label: 'Helm releases' } },
    Body: function ReleaseBody({ context }: { readonly context: CustomPageContextV1 }) { return <Release key={`${context.route.params.namespace}/${context.route.params.name}`} context={context} {...useConnected(context)} ObjectTask={ObjectTask} SecretKeys={SecretKeys} />; },
  };
  // A change of a release: its review, its run, and the recovery of one that nobody ended. Another target is another review.
  const about = (kind: string, title: string, icon: 'undo' | 'arrow-up' | 'activity' | 'trash', Page: (props: ReleaseProps) => ReactNode): CustomPageV1 => ({
    kind: 'custom', scope: 'connection', title, icon, layout: 'frame',
    definition: { kind, tile: { icon, tone: 'blue' }, identity: { name: 'name', facets: ['namespace'] }, list: { page: RELEASES_PAGE, label: 'Helm releases' } },
    Body: function ChangeBody({ context }: { readonly context: CustomPageContextV1 }) { return <Page key={keyOf(context, 'namespace', 'name', 'to', 'source', 'mark', 'chart', 'version', 'digest')} context={context} {...useConnected(context)} />; },
  });
  // An install is about no release yet. What a person chose for it stays while the other parameters change. Another chart in the address is another install, so the title and the plan are always of the same one.
  const install: CustomPageV1 = { kind: 'custom', scope: 'connection', title: 'Install chart', icon: 'plus', layout: 'frame', Body: function InstallBody({ context }: { readonly context: CustomPageContextV1 }) { return <Install key={keyOf(context, 'reference', 'repository', 'hub', 'mark', 'chart', 'version', 'digest', 'again', 'fromCluster', 'fromNamespace', 'fromName')} context={context} {...useConnected(context)} />; } };
  // A copy is an install too. Its tab says of which release it is, as the address does. The cluster is last, because its word there is a key and not a name.
  const copy: CustomPageV1 = { ...install, title: 'Copy release', icon: 'copy', definition: { kind: 'Copy', tile: { icon: 'copy', tone: 'blue' }, identity: { name: 'fromName', facets: ['fromNamespace', 'fromCluster'] }, list: { page: RELEASES_PAGE, label: 'Helm releases' } } };
  const sources: CustomPageV1 = { kind: 'custom', scope: 'plugin', title: 'Chart sources', icon: 'database', layout: 'pane', Body: ({ context }: { readonly context: CustomPageContextV1 }) => <Sources context={context} /> };
  return { ...fleetPages(useObjects), ...chartPages(useObjects), [SOURCES_PAGE]: sources, [INSTALL_PAGE]: install, [COPY_PAGE]: copy, [RELEASES_PAGE]: releases, [RELEASE_PAGE]: release, [ROLLBACK_PAGE]: about('Rollback', 'Helm rollback', 'undo', RollbackReview), [UPGRADE_PAGE]: about('Upgrade', 'Helm upgrade', 'arrow-up', Upgrade), [UNINSTALL_PAGE]: about('Uninstall', 'Helm uninstall', 'trash', Uninstall), [RUN_PAGE]: about('Rollout', 'Helm rollout', 'activity', props => <Rollout {...props} PodEvidence={PodEvidence} />), [RECOVERY_PAGE]: about('Recovery', 'Helm recovery', 'undo', RecoveryReview) } as const;
}
