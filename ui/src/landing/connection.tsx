import { Button, Checkbox, Disclosure, EmptyState, Field, KeyValue, Link, Notice, PageHeader, Pending, SectionCard, SectionGrid, Stack, Text, Toggle, type KeyValueRow, type PageHeaderCommands, type PageHeaderCrumb, ViewFrame } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useSyncExternalStore } from 'react';

import { useAnswered } from '../saved/store';

import { CONNECTION_PARAM, CONNECTION_TITLE, CONNECTIONS_PAGE, FAILED_WORDS, LANDING_PAGE, PLUGIN_TITLE, READING_WORDS } from './entry';
import { EDIT_IDENTITY, membership, pinOf, settingsAction, settingsCommands, useConnectionActions, useRefresh } from './hooks';
import { allowedOf, primaryOf, rowsOf, standingOf, toneOf } from './model';
import { NodeShellSettings } from './nodeShellSettings';
import { environmentWord } from './organization/environments';
import { FolderDialog } from './organization/FolderDialogs';
import { FOLDERS_KEY, useFolders } from './organization/folders';
import { IDENTITIES_KEY, SHEET_TITLE, useIdentities } from './organization/identities';
import { IdentitySheet } from './organization/IdentitySheet';
import { said } from './organization/rules';
import { ORGANIZATION_KEY } from './organization/schema';
import { useOrganization } from './organization/store';
import { AnswerNotice, FactValue, OrganizationNotice } from './parts';

// The settings of one connection: the connection the route's `id` names, as the host lists it, in panels that share rows where the width holds them. Connection: what the kubeconfig states of the context, read-only. Cluster: the facts the table shows. Organization: the rows of the
// connection's menu as controls (the tags and note, whose editor is the menu's own sheet and also sets the environment, which is said beside it; the folders, by hand or, read-only, by the rule that puts it in; the pin), made of the same `organize` and `tagging` as the menu's items. The header has the state,
// the verbs the menu has and the host asks for. Node shell: the plugin's settings that one connection may override, where the host has the accessor for them (`nodeShellSettings.tsx`). What else the mock draws here that is a setting OF the connection (namespaces, refresh, the kubeconfig, authentication) is not drawn.

/** What the kubeconfig states of the context, in the mock's words and order (the keys are `connection_labels.go`'s): a fact the connection does not state is left out, as the mock leaves it out. */
const CONTEXT: ReadonlyArray<readonly [label: string, key: string, mono?: true]> = [['Cluster', 'kubeconfig.cluster'], ['API server', 'kubernetes.server', true], ['User', 'kubeconfig.user'], ['Kubeconfig', 'kubeconfig.path', true], ['Default namespace', 'kubernetes.namespace']];

const TILE = { icon: 'server', tone: 'blue' } as const;

/** The saved documents the controls of the organization are drawn from: they wait until the host has answered each (a pin that is not read yet is not an unpinned connection). */
const KEYS = [ORGANIZATION_KEY, FOLDERS_KEY, IDENTITIES_KEY];

export function ConnectionSettings({ context }: { readonly context: CustomPageContextV1 }) {
  const { connections, openPage, plugin, route, settings } = context;
  const view = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  const organization = useOrganization(plugin);
  const identities = useIdentities(plugin);
  const filing = useFolders(plugin);
  const answered = useAnswered(plugin, KEYS);
  const pins = organization?.pins;
  const rows = useMemo(() => rowsOf(view.connections, pins, undefined, identities?.known, filing?.folders), [view.connections, pins, identities?.known, filing?.folders]);
  const { open, run, organize, tagging, answer, dismiss, editing, stopEditing, dialog, stopDialog } = useConnectionActions(context, rows, organization, identities, filing);
  const { refreshing, refresh } = useRefresh(connections);
  const key = route.params[CONNECTION_PARAM];
  const row = rows.find((candidate) => candidate.key === key);
  const home: PageHeaderCrumb = { label: PLUGIN_TITLE, onSelect: openPage === undefined ? undefined : () => { openPage({ page: LANDING_PAGE }); } };

  // A key the host does not list (the connection was removed, or its kubeconfig changed) is a state of its own and not a crash; until the host has answered, or when it could not, the page says that instead.
  if (row === undefined) {
    const header = <PageHeader title={CONNECTION_TITLE} tile={TILE} path={[home, { label: CONNECTION_TITLE }]} />;
    return (
      <ViewFrame label={CONNECTION_TITLE} header={header}>
        <Stack gap={12}>
          {!view.loaded ? <Text as="p" tone="muted"><Pending>{READING_WORDS}</Pending></Text> : view.failed ? (
            <Notice tone="error" live="alert" actions={<Button size="compact" busy={refreshing} onClick={refresh}>Retry</Button>}>{FAILED_WORDS}</Notice>
          ) : (
            <Stack gap={12} align="center">
              <EmptyState icon="server" title="Connection not found" hint="" action={settingsAction(settings)} />
              <Link to={{ page: CONNECTIONS_PAGE }}>Back to Connections</Link>
            </Stack>
          )}
        </Stack>
      </ViewFrame>
    );
  }

  const { word, role } = standingOf(row);
  const connected = row.state === 'connected';
  const allowed = allowedOf(row);
  const first = primaryOf(row);
  const pin = pinOf(row, organize);
  const { folders: foldering } = organize;
  const labels = view.connections.find((candidate) => candidate.key === key)?.labels ?? {};
  const commands: PageHeaderCommands = {
    primary: connected
      ? { id: 'open', label: 'Open cluster', icon: 'arrow-right', disabledReason: allowed.open, onSelect: () => { open(row); } }
      : { id: 'connect', label: first.label === 'Open' ? 'Connect' : first.label, icon: 'plug', disabledReason: allowed.connect, onSelect: () => { run('connect', row); } },
    // Where a certificate is not trusted the mock sends the person to the plugin's settings, and a retry alone will not help.
    secondary: [{ id: 'identity', label: EDIT_IDENTITY, icon: 'pencil', onSelect: () => { connections.editIdentity?.(row.key); } }, ...(connected ? [{ id: 'check', label: 'Check connection', icon: 'circle-check' as const, disabledReason: allowed.check, onSelect: () => { run('check', row); } }] : []), ...(row.state === 'certificate' ? (settingsCommands(settings).secondary ?? []) : [])],
    danger: connected ? { id: 'disconnect', label: 'Disconnect', icon: 'unplug', disabledReason: allowed.disconnect, onSelect: () => { run('disconnect', row); } } : undefined,
    menu: [{ id: 'remove', label: 'Remove connection…', icon: 'trash', destructive: true, disabled: allowed.remove, onSelect: () => { run('remove', row); } }],
  };
  const facts: readonly KeyValueRow[] = [{ label: 'Display name', value: row.name }, ...CONTEXT.flatMap(([label, name, mono]) => (labels[name] ? [{ label, value: labels[name], mono }] : []))];

  const header = <PageHeader title={row.name} path={[home, { label: row.name, identity: row.identity }]} identity={row.identity} state={{ label: word, role }} facts={[{ text: CONNECTION_TITLE }]} commands={commands} />;
  return (
    <ViewFrame label={`${CONNECTION_TITLE}: ${row.name}`} header={header}>
      <Stack gap={12}>
        {answer === undefined ? null : <AnswerNotice answer={answer} onDismiss={dismiss} />}
        {[organization?.sentence, filing?.sentence, identities?.sentence].map((sentence) => (sentence === undefined ? null : <OrganizationNotice key={sentence} sentence={sentence} />))}
        {row.reason === undefined ? null : (
          <Notice tone={toneOf(row.role) ?? 'info'} title={row.word} live="status" actions={row.credentialRefused === true && connections.openCredentials !== undefined ? <Button size="compact" icon="key-round" onClick={connections.openCredentials}>Credentials</Button> : undefined}>
            {row.reason}
          </Notice>
        )}
        <SectionGrid
          sections={[
            {
              id: 'connection',
              content: (
                <SectionCard title="Connection" pad>
                  <KeyValue rows={facts} />
                </SectionCard>
              ),
            },
            {
              id: 'cluster',
              // The platform and the region are the row's (`rowsOf`: what the labels state), which the folders' rules, the facets and the search read: this page has one notion of each. Only the version has no other source than what the cluster says.
              content: (
                <SectionCard title="Cluster" pad>
                  <KeyValue rows={[{ label: 'Platform', value: row.platform }, { label: 'Region', value: row.region }, { label: 'Kubernetes', value: <FactValue plugin={plugin} row={row} fact="version" /> }]} />
                </SectionCard>
              ),
            },
            {
              id: 'organization',
              content: !answered || tagging === undefined ? null : (
                <SectionCard title="Organization" pad>
                  <Stack gap={12}>
                    <Field label={SHEET_TITLE} layout="row" help={row.tags === undefined || row.tags.length === 0 ? undefined : row.tags.join(', ')}>
                      <Button size="compact" icon="pencil" disabledReason={tagging.unavailable(row)} onClick={() => { void tagging.edit(row); }}>Edit…</Button>
                    </Field>
                    <KeyValue rows={[{ label: 'Environment', value: environmentWord(row.environment) }]} />
                    {foldering === undefined ? null : (
                      <Disclosure title="Folders" meta={`${String(row.folders.length)} of ${String(foldering.folders.length)}`} defaultOpen aside={<Button size="compact" variant="ghost" icon="folder-plus" disabledReason={foldering.sentence} onClick={() => { organize.create(row); }}>New folder…</Button>}>
                        <Stack gap={12}>
                          {foldering.folders.length === 0 ? <Text as="p" tone="muted">No folders</Text> : null}
                          {foldering.folders.map((folder) => {
                            const { checked, disabled, onChange } = membership(row, folder, organize.save, foldering.change);
                            const why = disabled === undefined ? undefined : `${disabled}: ${said(folder.rules)}`;
                            return (
                              <Field key={folder.id} label={folder.name} layout="row" help={why}>
                                <Checkbox checked={checked} disabledReason={why ?? organize.unavailable(row, foldering.sentence)} onCheckedChange={onChange} />
                              </Field>
                            );
                          })}
                        </Stack>
                      </Disclosure>
                    )}
                    {pin === undefined ? null : (
                      <Field label="Pinned" layout="row">
                        <Toggle checked={row.pinned} disabledReason={pin.disabled} onCheckedChange={pin.toggle} />
                      </Field>
                    )}
                  </Stack>
                </SectionCard>
              ),
            },
            {
              id: 'node-shell',
              content: settings?.connection === undefined ? null : <NodeShellSettings key={row.key} accessor={settings.connection} connection={row.key} identity={row.identity} name={row.name} openSettings={settings.open} />,
            },
          ]}
        />
        {editing === undefined || identities === undefined ? null : <IdentitySheet target={editing} identities={identities} onClose={stopEditing} />}
        {dialog === undefined || filing === undefined ? null : <FolderDialog folders={filing} dialog={dialog} onClose={stopDialog} />}
      </Stack>
    </ViewFrame>
  );
}
