import { EmptyState, Icon, ListRows, LoadingBody, SearchField, Sheet, Stack, Status, type LinkTarget, type ListRow } from '@omniviewdev/kit';
import type { ConnectionsHostV1, ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useState, useSyncExternalStore } from 'react';

import { connectionName } from '../host';

import styles from './charts.module.css';
import { Leading } from './parts';

/** As many clusters as are looked through without a search. */
const FEW = 8;

/** What happened, of a line that goes on to say what to do about it. The whole line is the tip. */
const causeOf = (reason: string) => reason.trim().split(/\.\s/)[0].replace(/\.$/, '');

/** Which cluster a chart is installed in. A page about charts is read in none, so the person says it, and connects one here where that is needed. */
export function ClusterSheet({ title, connections, to, close }: { readonly title: string; readonly connections: ConnectionsHostV1; readonly to: (cluster: string) => LinkTarget; readonly close: () => void }) {
  const { connections: all, loaded, failed } = useSyncExternalStore(connections.subscribe, connections.getSnapshot), [query, search] = useState(''), [refused, refuse] = useState<{ readonly key: string; readonly name: string; readonly reason: string }>();
  const connect = (connection: ConnectionV1) => {
    const { key } = connection;
    refuse(undefined);
    void connections.connect(key).then(answer => { if (!answer.ok && !answer.cancelled) refuse({ key, name: connectionName(connection, all), reason: answer.reason }); });
  };
  const rowOf = (connection: ConnectionV1): ListRow => {
    const { key, description, role, word, state, busy } = connection, name = connectionName(connection, all);
    const cells = (does: string, what: string, more: string | undefined) => ({
      id: key, identity: connection.identity, title: <><span className={styles.unseen}>{`${does} `}</span>{name}</>, detail: <span className={styles.stand}><Status role={role}>{word}</Status>{more && <span>{more}</span>}</span>,
      meta: <span className={styles.next} aria-hidden>{what}<Icon name="arrow-right" /></span>,
    });
    if (state === 'connected') return { ...cells('Install in', 'Install here', description), to: to(key) };
    const why = busy ? undefined : connection.reason ?? (refused?.key === key ? refused.reason : undefined);
    return { ...cells('Connect', 'Connect', why ? causeOf(why) : description), tip: why, disabledReason: busy ? word : undefined, onActivate: () => { connect(connection); } };
  };
  const term = query.trim().toLowerCase(), found = all.filter(connection => connectionName(connection, all).toLowerCase().includes(term));
  const here = found.filter(({ state }) => state === 'connected'), away = found.filter(({ state }) => state !== 'connected');
  const again = () => { void connections.refresh(); };
  return <Sheet title={title} icon="server" size="narrow" onClose={close}><Stack gap={16}>
    <span role="status" className={styles.unseen}>{refused && `${refused.name} not connected: ${causeOf(refused.reason)}`}</span>
    {all.length > FEW && <SearchField label="Search clusters" placeholder="Search clusters" value={query} onValueChange={search} />}
    {here.length > 0 && <Leading close={close}><ListRows label="Connected" rows={here.map(rowOf)} /></Leading>}
    {away.length > 0 && <ListRows label="Not connected" rows={away.map(rowOf)} />}
    {found.length === 0 && (!loaded ? <LoadingBody label="Clusters" columns={1} /> : failed ? <EmptyState compact icon="triangle-alert" title="Connections not read" action={{ label: 'Retry', icon: 'refresh', onSelect: again }} /> : <EmptyState compact icon="server" title={term ? 'No matching clusters' : 'No clusters'} />)}
  </Stack></Sheet>;
}
