import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v2';

import { admit as admitFolders, documentOf as foldersDocument, EMPTY as FOLDERS_EMPTY, FOLDERS_KEY } from './folders';
import { admit as admitIdentities, documentOf as identitiesDocument, EMPTY as IDENTITIES_EMPTY, IDENTITIES_KEY } from './identities';
import { admit as admitMigration, documentOf as migrationDocument, EMPTY as MIGRATION_EMPTY, MIGRATION_KEY } from './migration';
import { admit as admitRecent, documentOf as recentDocument, EMPTY as RECENT_EMPTY, RECENT_KEY } from './recent';
import { admit as admitPins, documentOf as pinsDocument, EMPTY as PINS_EMPTY, ORGANIZATION_KEY } from './schema';
import { useStored } from './store';
import { admit as admitTable, documentOf as tableDocument, EMPTY as TABLE_EMPTY, TABLE_KEY } from './table';
import { admit as admitViews, documentOf as viewsDocument, EMPTY as VIEWS_EMPTY, VIEWS_KEY } from './views';

/** A document that cannot be read: its plain name, the sheet's one line of what Reset removes and its button, its store, what the store held when the page drew it (what Reset asks about, copies and swaps over) and the empty document that replaces it. */
export type Resettable = { readonly name: string; readonly removes: string; readonly action: string; readonly store: PluginData; readonly shown: PluginDataSnapshot; readonly empty: unknown };

const KEYS: ReadonlyArray<{ readonly name: string; readonly removes: string; readonly action: string; readonly admit: (value: unknown) => { readonly kind: string }; readonly empty: unknown }> = [
  { name: 'pins and the Connections card\'s collapse', removes: 'Removes all pins.', action: 'Reset pins', admit: admitPins, empty: pinsDocument(PINS_EMPTY) },
  { name: 'folders', removes: 'Removes all saved folders on this computer.', action: 'Reset folders', admit: admitFolders, empty: foldersDocument(FOLDERS_EMPTY) },
  { name: 'tags and notes', removes: 'Removes all tags and notes on this computer.', action: 'Reset tags and notes', admit: admitIdentities, empty: identitiesDocument(IDENTITIES_EMPTY) },
  { name: 'recent connections', removes: 'Removes all recent connections on this computer.', action: 'Reset recent connections', admit: admitRecent, empty: recentDocument(RECENT_EMPTY) },
  { name: 'saved views', removes: 'Removes all saved views on this computer.', action: 'Reset saved views', admit: admitViews, empty: viewsDocument(VIEWS_EMPTY) },
  { name: 'table layout', removes: 'Removes the saved table layout on this computer.', action: 'Reset table layout', admit: admitTable, empty: tableDocument(TABLE_EMPTY) },
  { name: 'import record', removes: 'Removes the import record on this computer.', action: 'Reset import record', admit: admitMigration, empty: migrationDocument(MIGRATION_EMPTY) },
];

export function useResettable(plugin: string): readonly Resettable[] {
  const sources = [useStored(plugin, ORGANIZATION_KEY), useStored(plugin, FOLDERS_KEY), useStored(plugin, IDENTITIES_KEY), useStored(plugin, RECENT_KEY), useStored(plugin, VIEWS_KEY), useStored(plugin, TABLE_KEY), useStored(plugin, MIGRATION_KEY)];
  return KEYS.flatMap(({ name, removes, action, admit, empty }, at) => {
    const { store, snapshot } = sources[at];
    return store !== undefined && admit(snapshot.value).kind === 'unreadable' ? [{ name, removes, action, store, shown: snapshot, empty }] : [];
  });
}
