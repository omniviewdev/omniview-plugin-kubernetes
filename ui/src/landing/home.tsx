import { Button, EmptyState, Notice, PageHeader, Pending, Stack, Text, ViewFrame } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useState, useSyncExternalStore } from 'react';

import { useAnswered } from '../saved/store';

import { connectionColumns } from './collection';
import { CONNECTIONS_PAGE, FAILED_WORDS, FOLDER_LIMIT, HOME_LIMIT, LANDING_TILE, NONE_TITLE, PLUGIN_TITLE, READING_WORDS } from './entry';
import { settingsAction, settingsCommands, useConnectionActions, useRefresh } from './hooks';
import styles from './landing.module.css';
import { homeOrder, rowsOf, summaryOf } from './model';
import { DeleteFolderDialog, FolderDialog } from './organization/FolderDialogs';
import { useFolders } from './organization/folders';
import { FolderSheet } from './organization/FolderSheet';
import { IDENTITIES_KEY, useIdentities } from './organization/identities';
import { IdentitySheet } from './organization/IdentitySheet';
import { useImport } from './organization/import';
import { ImportOffer, ImportSheet } from './organization/ImportSheet';
import { RECENT_KEY, useRecent } from './organization/recent';
import { ORGANIZATION_KEY } from './organization/schema';
import { useOrganization } from './organization/store';
import { ViewDialog } from './organization/ViewDialogs';
import { useViews } from './organization/views';
import { useOrganize } from './organize';
import { AnswerNotice, ItemMenu, OrganizationNotice } from './parts';
import { folderParams } from './place';
import { ConnectionsSection, ViewsSection } from './sections';

// The plugin's home page, the page the window opens when the plugin is opened and no connection is chosen (the mock's `renderHome`, k8s-connections.js): the plugin's header, with how the connections stand in its facts
// line and the Refresh that reads them again (and the command to the plugin's settings, where the host has Settings to open), and its cards (`sections.tsx`, the mock's `homeCards`): the connections, the first eight of them as the rows of a compact table with the action each is offered, and the way to all of them when there are more;
// a card for each folder, with the first five of its connections (put there by hand or by its rules) and the way to all of them when there are more; and the saved views. The connections are the window's (`context.connections`: the host's own list, words and way of opening one); nothing here keeps a list of them. The order is the mock's (`homeOrder`): the
// person's pins first, in the order they were pinned (`organization/`, where the host keeps their organization), then the connections they opened lately, the most recent first (`organization/recent.ts`), then the host's: by name.
// The cards draw the connections, so they wait until the host has answered the keys the rows are drawn from (earlier they would show a list in the wrong order, or a folder without its connections), and a key that cannot be read leaves out its own card alone
// (the folders, or the tags their rules read; the views). A host that keeps no saved data draws the card of the connections only. The folders and the views are in the order the person put them in, and each has a `…` menu (`organize.ts`: open, change, move, delete); a card's collapse is remembered.

/** The keys the rows of every card are drawn from: the pins, the connections opened lately (the order) and the tags. */
const ROWS = [ORGANIZATION_KEY, RECENT_KEY, IDENTITIES_KEY];

/** What the cards' dialogs do when the person leaves the page they were opened from: nothing, since the home page is not at the folder or the view that is deleted. */
const stay = (): void => undefined;

export function Home({ context }: { readonly context: CustomPageContextV1 }) {
  const { connections, plugin, settings } = context;
  const view = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  const organization = useOrganization(plugin);
  const identities = useIdentities(plugin);
  const opened = useRecent(plugin);
  const pins = organization?.pins;
  const details = identities?.known;
  const [reviewing, setReviewing] = useState(false);
  const importing = useImport(plugin, reviewing, connections);
  const filing = useFolders(plugin);
  const rows = useMemo(() => rowsOf(view.connections, pins, opened, details, filing?.folders), [view.connections, pins, opened, details, filing?.folders]);
  const listed = useMemo(() => homeOrder(rows, pins ?? []), [rows, pins]);
  const saved = useViews(plugin);
  const answered = useAnswered(plugin, ROWS);
  // What cannot be read is left out: a folder's card needs the tags its rules read (the folders and the views that cannot be read are none). The views wait for the folders, so that no card is drawn above one that is not yet.
  const folders = details === undefined ? [] : (filing?.folders ?? []);
  const views = filing?.loading === true ? [] : (saved?.views ?? []);
  const { menu, open, answer, dismiss, tell, editing, stopEditing, overflow, dialog, stopDialog } = useConnectionActions(context, rows, organization, identities, filing);
  const organize = useOrganize(context.openPage, organization, filing, saved, tell);
  const columns = useMemo(() => connectionColumns({ plugin, menu, open }), [plugin, menu, open]);
  const { refreshing, refresh } = useRefresh(connections);

  // The counts are said once the list is read, and not when the read failed and there is no list to count.
  const counted = view.loaded && (!view.failed || rows.length > 0);

  const header = (
    <PageHeader
      title={PLUGIN_TITLE}
      tile={LANDING_TILE}
      facts={counted ? summaryOf(rows).map((text) => ({ text })) : undefined}
      commands={{ ...settingsCommands(settings), utility: { id: 'refresh', label: 'Refresh connections', icon: 'refresh', busy: refreshing, onSelect: refresh }, menu: importing === undefined ? overflow : [...(overflow ?? []), { id: 'import', label: 'Import previous version…', icon: 'arrow-down-to-line', onSelect: () => { setReviewing(true); } }] }}
    />
  );

  return (
    <ViewFrame label={PLUGIN_TITLE} header={header}>
      <Stack gap={12}>
        {answer === undefined ? null : <AnswerNotice answer={answer} onDismiss={dismiss} />}
        {importing === undefined ? null : <ImportOffer importing={importing} onReview={() => { setReviewing(true); }} tell={tell} />}
        {organization?.sentence === undefined ? null : <OrganizationNotice sentence={organization.sentence} />}
        {filing?.sentence === undefined ? null : <OrganizationNotice sentence={filing.sentence} />}
        {identities?.sentence === undefined ? null : <OrganizationNotice sentence={identities.sentence} />}
        {saved?.sentence === undefined ? null : <OrganizationNotice sentence={saved.sentence} />}
        {view.failed ? (
          <Notice
            tone="error"
            live="alert"
            actions={
              <Button size="compact" busy={refreshing} onClick={refresh}>
                Retry
              </Button>
            }
          >
            {FAILED_WORDS}
          </Notice>
        ) : null}
        {view.loaded ? null : (
          <Text as="p" tone="muted">
            <Pending>{READING_WORDS}</Pending>
          </Text>
        )}
        {view.loaded && !view.failed && rows.length === 0 ? <EmptyState icon="server" title={NONE_TITLE} hint="" action={settingsAction(settings)} /> : null}
        {rows.length === 0 || !answered ? null : (
          <>
            {filing === undefined ? null : <span role="status" className={styles.said}>{organize.said}</span>}
            <ConnectionsSection pageEntry title="Connections" rows={listed} limit={HOME_LIMIT} to={{ page: CONNECTIONS_PAGE }} columns={columns} menu={menu} collapse={organize.collapse.connections} />
            {folders.map((folder) => (
              <ConnectionsSection key={folder.id} title={folder.name} rows={rows.filter((row) => row.folders.includes(folder.id))} limit={FOLDER_LIMIT} to={{ page: CONNECTIONS_PAGE, params: folderParams(folder.id) }} columns={columns} menu={menu} collapse={organize.collapse.folder(folder)} actions={<ItemMenu menu={organize.folderMenu} kind="folder" item={folder} />} />
            ))}
            {views.length === 0 ? null : <ViewsSection views={views} menu={organize.viewMenu} />}
          </>
        )}
        {editing === undefined || identities === undefined ? null : <IdentitySheet target={editing} identities={identities} onClose={stopEditing} />}
        {dialog === undefined || filing === undefined ? null : <FolderDialog folders={filing} dialog={dialog} onClose={stopDialog} />}
        {organize.asked === undefined || filing === undefined ? null : organize.asked.kind === 'edit' ? (
          <FolderSheet folder={organize.asked.folder} folders={filing} rows={rows} onClose={organize.stopAsking} />
        ) : (
          <DeleteFolderDialog folders={filing} folder={organize.asked.folder} onLeave={stay} onClose={organize.stopAsking} />
        )}
        {organize.naming === undefined || saved === undefined ? null : <ViewDialog views={saved} ask={organize.naming} onLeave={stay} onClose={organize.stopNaming} />}
        {importing !== undefined && reviewing ? <ImportSheet importing={importing} onClose={() => { setReviewing(false); }} /> : null}
      </Stack>
    </ViewFrame>
  );
}
