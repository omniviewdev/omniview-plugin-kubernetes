import { Button, EmptyState, ListRows, LoadingBody, Notice, SearchField, Sheet, Stack, Status, type LinkTarget, type ListRow } from '@omniviewdev/kit';
import type { ConnectionsHostV1, ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useState, useSyncExternalStore } from 'react';

import { connectionName } from '../host';

import { Leading } from './parts';

/** As many clusters as are looked through without a search. */
const FEW = 8;

/** Which cluster a chart is installed in. A page about charts is read in none, so the person says it, and connects one here where that is needed. */
export function ClusterSheet({ title, connections, to, close }: { readonly title: string; readonly connections: ConnectionsHostV1; readonly to: (cluster: string) => LinkTarget; readonly close: () => void }) {
  const { connections: all, loaded, failed } = useSyncExternalStore(connections.subscribe, connections.getSnapshot), [query, search] = useState(''), [refused, refuse] = useState<{ readonly name: string; readonly reason: string }>();
  const connect = (key: string, name: string) => {
    refuse(undefined);
    void connections.connect(key).then(answer => { if (!answer.ok && !answer.cancelled) refuse({ name, reason: answer.reason }); });
  };
  const rowOf = (connection: ConnectionV1): ListRow => {
    const { key, description, role, word, state, busy } = connection, name = connectionName(connection, all), cells = { id: key, title: name, detail: description, meta: <Status role={role}>{word}</Status> };
    return state === 'connected' ? { ...cells, to: to(key) }
      : { ...cells, aside: <Button size="row" disabledReason={busy ? word : undefined} onClick={() => { connect(key, name); }}>Connect</Button> };
  };
  const term = query.trim().toLowerCase(), found = all.filter(connection => connectionName(connection, all).toLowerCase().includes(term));
  const here = found.filter(({ state }) => state === 'connected'), away = found.filter(({ state }) => state !== 'connected');
  const again = () => { void connections.refresh(); };
  return <Sheet title={title} icon="server" size="narrow" onClose={close}><Stack gap={16}>
    {refused && <Notice tone="error" live="status" title={`${refused.name} not connected`} description={refused.reason} />}
    {all.length > FEW && <SearchField label="Search clusters" placeholder="Search clusters" value={query} onValueChange={search} />}
    {here.length > 0 && <Leading close={close}><ListRows label="Connected" rows={here.map(rowOf)} /></Leading>}
    {away.length > 0 && <ListRows label="Not connected" rows={away.map(rowOf)} />}
    {found.length === 0 && (!loaded ? <LoadingBody label="Clusters" columns={1} /> : failed ? <EmptyState compact icon="triangle-alert" title="Connections not read" action={{ label: 'Retry', icon: 'refresh', onSelect: again }} /> : <EmptyState compact icon="server" title={term ? 'No matching clusters' : 'No clusters'} />)}
  </Stack></Sheet>;
}
