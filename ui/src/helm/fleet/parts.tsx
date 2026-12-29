import { Button, ListRows, Notice, Sheet, Stack, Status, type DataViewState, type ListRow, type IconName } from '@omniviewdev/kit';
import { useState } from 'react';

import { emptyState } from '../grasp';
import { Word } from '../views/parts';
import { age, face, plural, when, type Face } from '../views/words';

import type { Fleet } from './clusters';
import type { Holds } from './holds';
import { graspIn, standOf, type Cluster, type Stand } from './rows';

// What the pages of all clusters share: which clusters are in them, and the way to connect the others.

/** Why nobody can say what is held, or why the last press on Hold did nothing. */
export function HoldNotice({ holds: { fault, retry }, refused }: { readonly holds: Holds; readonly refused: string | undefined }) {
  return <>
    {fault !== undefined && <Notice tone="warning" live="status" title={fault} actions={<Button size="compact" icon="refresh" onClick={retry}>Retry</Button>} />}
    {refused !== undefined && <Notice tone="warning" live="status" title={refused} />}
  </>;
}

export const faces: Record<Stand, Face> = {
  live: face('healthy', 'Live'), reading: { role: 'progress', label: 'Reading', motion: 'auto' }, notLive: face('attention', 'Not live'), incomplete: face('attention', 'Incomplete'), noAccess: face('attention', 'No access'), signIn: face('attention', 'Needs sign-in'),
  lost: face('error', 'Lost contact'), noAnswer: face('error', 'No answer'), notConnected: face('stopped', 'Not connected'),
};
/** `Lost contact 5 min`. */
export const standWord = (cluster: Cluster, now: string) => { const stand = standOf(cluster), { label } = faces[stand]; return stand === 'lost' && cluster.at ? `${label} ${age(cluster.at, now)}` : label; };

function lineOf(cluster: Cluster, now: string, connect: (id: string) => void): ListRow {
  const { id, label, state, rows, at, why, only, partial, connection } = cluster, busy = connection.busy !== undefined || connection.state === 'connecting', stand = standOf(cluster);
  return {
    id, title: label, identity: connection.identity, tip: at && when(at, now), meta: busy ? <Status role={connection.role}>{connection.word}</Status> : <Word face={{ ...faces[stand], label: standWord(cluster, now) }} />,
    detail: [rows.length > 0 && plural(rows.length, 'release'), at && stand === 'notConnected' && `${age(at, now)} ago`, only && `${only} only`, partial && !only && 'Not every namespace', why].filter(Boolean).join(' · ') || undefined,
    ...(state === 'away' || stand === 'signIn' ? { aside: <Button size="row" disabledReason={busy ? connection.word : undefined} onClick={() => { connect(id); }}>Connect</Button> } : {}),
  };
}
function ClustersSheet({ fleet: { clusters, now, connect }, close }: { readonly fleet: Fleet; readonly close: () => void }) {
  const [refused, refuse] = useState<{ readonly label: string; readonly reason: string }>();
  // Only this press connects a cluster.
  const press = (id: string) => {
    refuse(undefined);
    void connect(id).then(answer => { if (!answer.ok && !answer.cancelled) refuse({ label: clusters.find(cluster => cluster.id === id)?.label ?? 'Cluster', reason: answer.reason }); });
  };
  const away = clusters.filter(({ state }) => state === 'away'), here = clusters.filter(({ state }) => state !== 'away');
  return <Sheet title="Clusters" icon="server" meta={`${here.length} of ${clusters.length} connected`} onClose={close}>
    <Stack gap={16}>
      {refused && <Notice tone="error" live="status" title={`${refused.label} not connected`} description={refused.reason} />}
      {away.length > 0 && <ListRows label="Not connected" rows={away.map(cluster => lineOf(cluster, now, press))} />}
      {here.length > 0 && <ListRows label="Connected" rows={here.map(cluster => lineOf(cluster, now, press))} />}
    </Stack>
  </Sheet>;
}

/** What keeps a cluster out of a page or its rows from being of now, the worst first. */
const gaps: readonly Stand[] = ['noAccess', 'signIn', 'lost', 'noAnswer', 'incomplete', 'notLive', 'notConnected'];
export type ClustersControl = ReturnType<typeof useClusters>;
/** The button that says what is missing, and the sheet behind it. */
export function useClusters(fleet: Fleet) {
  const [open, setOpen] = useState(false), { clusters } = fleet;
  const missing = gaps.flatMap(stand => { const count = clusters.filter(cluster => standOf(cluster) === stand).length; return count ? [`${count} ${faces[stand].label.toLowerCase()}`] : []; });
  const bad = clusters.some(cluster => !['live', 'reading', 'notConnected'].includes(standOf(cluster)));
  const show = () => { setOpen(true); };
  const label = missing.join(' · ') || 'Clusters', icon: IconName = bad ? 'triangle-alert' : 'server';
  return {
    show, connected: clusters.filter(({ state }) => state !== 'away').length,
    button: clusters.length > 0 && <Button variant="ghost" size="compact" icon={icon} onClick={show}>{label}</Button>,
    /** The same, as a command of a page's header. */
    commands: clusters.length > 0 ? [{ id: 'clusters', label, icon, onSelect: show }] : [],
    sheet: open && <ClustersSheet fleet={fleet} close={() => { setOpen(false); }} />,
  };
}

/** What a page says while it has no row at all. */
export function emptyOf({ state, clusters, refresh }: Fleet, { show, connected }: Pick<ClustersControl, 'show' | 'connected'>, title: string): DataViewState {
  if (state === 'reading') return { kind: 'loading' };
  if (state === 'failed') return { kind: 'error', message: 'Connections not read', onRetry: refresh };
  if (!clusters.length) return { kind: 'empty', title: 'No clusters' };
  if (!connected) return { kind: 'empty', title: 'No connected clusters', action: { label: 'Connect…', onSelect: show } };
  return emptyState(graspIn(clusters), { kind: 'empty', title }, { label: 'Clusters', onSelect: show });
}
/** What is known of the releases that the page counts. */
export const graspOfFleet = ({ state, clusters }: Fleet) => state === 'reading' ? 'reading' : state === 'failed' ? 'unread' : graspIn(clusters);
/** The state of the whole page for its header. It is live only when every cluster is that it shows or should show. */
export function factsOf({ clusters }: Fleet): readonly { readonly text: string; readonly icon?: 'server' }[] {
  const shown = clusters.filter(({ state, rows }) => state !== 'away' || rows.length > 0).map(standOf), reading = shown.filter(stand => stand === 'reading').length, live = shown.filter(stand => stand === 'live').length;
  return [{ text: plural(shown.length, 'cluster'), icon: 'server' }, ...(!shown.length ? [] : reading ? [{ text: `Reading ${reading}` }] : [{ text: live === shown.length ? 'Live' : `${live} of ${shown.length} live` }])];
}
/** Whether every release of the connected clusters is in the rows. */
export const isWhole = (fleet: Fleet) => graspOfFleet(fleet) === 'known';
