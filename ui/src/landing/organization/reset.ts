import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v1';

import { admit as admitFolders, documentOf as foldersDocument, EMPTY as FOLDERS_EMPTY, FOLDERS_KEY } from './folders';
import { admit as admitIdentities, documentOf as identitiesDocument, EMPTY as IDENTITIES_EMPTY, IDENTITIES_KEY } from './identities';
import { admit as admitMigration, documentOf as migrationDocument, EMPTY as MIGRATION_EMPTY, MIGRATION_KEY } from './migration';
import { admit as admitRecent, documentOf as recentDocument, EMPTY as RECENT_EMPTY, RECENT_KEY } from './recent';
import { admit as admitPins, documentOf as pinsDocument, EMPTY as PINS_EMPTY, ORGANIZATION_KEY } from './schema';
import { useStored } from './store';
import { admit as admitTable, documentOf as tableDocument, EMPTY as TABLE_EMPTY, TABLE_KEY } from './table';
import { admit as admitViews, documentOf as viewsDocument, EMPTY as VIEWS_EMPTY, VIEWS_KEY } from './views';

/** A document that cannot be read: its plain name, its store, what the store held when the page drew it (what Reset asks about, copies and swaps over), the empty document that replaces it and, where Reset does more than that, what the person is told it does. */
export type Resettable = { readonly name: string; readonly store: PluginData; readonly shown: PluginDataSnapshot; readonly empty: unknown; readonly after?: string };

const KEYS: ReadonlyArray<{ readonly name: string; readonly admit: (value: unknown) => { readonly kind: string }; readonly empty: unknown; readonly after?: string }> = [
  { name: 'pins and the Connections card\'s collapse', admit: admitPins, empty: pinsDocument(PINS_EMPTY) },
  { name: 'folders', admit: admitFolders, empty: foldersDocument(FOLDERS_EMPTY) },
  { name: 'tags and notes', admit: admitIdentities, empty: identitiesDocument(IDENTITIES_EMPTY) },
  { name: 'recent connections', admit: admitRecent, empty: recentDocument(RECENT_EMPTY) },
  { name: 'saved views', admit: admitViews, empty: viewsDocument(VIEWS_EMPTY) },
  { name: 'table layout', admit: admitTable, empty: tableDocument(TABLE_EMPTY) },
  { name: 'import record', admit: admitMigration, empty: migrationDocument(MIGRATION_EMPTY), after: 'The offer to import from the previous version will return.' },
];

export function useResettable(plugin: string): readonly Resettable[] {
  const sources = [useStored(plugin, ORGANIZATION_KEY), useStored(plugin, FOLDERS_KEY), useStored(plugin, IDENTITIES_KEY), useStored(plugin, RECENT_KEY), useStored(plugin, VIEWS_KEY), useStored(plugin, TABLE_KEY), useStored(plugin, MIGRATION_KEY)];
  return KEYS.flatMap(({ name, admit, empty, after }, at) => {
    const { store, snapshot } = sources[at];
    return store !== undefined && admit(snapshot.value).kind === 'unreadable' ? [{ name, store, shown: snapshot, empty, after }] : [];
  });
}
