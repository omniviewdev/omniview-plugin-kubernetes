import { DataTable, Link, SectionCard, Status, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { isUnanswered, valueOf, whyNot, type Member, type ReleaseAct, type ReleaseFacts, type Volume } from './facts';
import { Unknown, Unread } from './parts';
import { lastSeen, plural, statusProps } from './words';

const memberOf = ({ ref }: Volume): Member => ({ id: `/${ref.kind}/${ref.namespace ?? ''}/${ref.name}`, ref, relation: 'manifest', live: { state: 'unknown', reason: 'Not read' } });

/** The claims that hold the data of a release. A StatefulSet makes most of them, so no manifest names them, and they stay when the release goes. */
export function VolumesCard({ facts: { volumes, head }, act: { link } }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const read = volumes && valueOf(volumes), old = volumes?.state === 'stale';
  const columns = useMemo((): readonly DataTableColumn<Volume>[] => [
    { id: 'claim', header: 'Claim', fit: 'id', text: item => item.ref.name, cell: item => { const to = link.object?.(memberOf(item)); return to ? <Link to={to}>{item.ref.name}</Link> : <Text>{item.ref.name}</Text>; } },
    { id: 'state', header: 'Status', fit: 'fixed', width: old ? 124 : 96, cell: item => { const shown = old ? lastSeen(item.state.label) : item.state; return <Status {...statusProps(shown)}>{shown.label}</Status>; } },
    { id: 'size', header: 'Size', fit: 'fixed', width: 72, align: 'end', cell: item => <Text>{item.size ?? ''}</Text> },
    { id: 'class', header: 'Class', fit: 'fixed', width: 104, cell: item => <Text tone="muted">{item.storageClass ?? ''}</Text> },
  ], [link, old]);
  if (!volumes || head.status === 'Uninstalled') return null;
  if (isUnanswered(volumes)) return <Unread title="Volumes" why={whyNot(volumes)} />;
  if (!read) return null;
  const [gap] = read.gaps;
  if (!read.items.length) return gap ? <Unread title="Volumes" why={whyNot(gap.why)} /> : null;
  return <SectionCard title="Volumes" count={read.items.length + read.more} actions={gap && <Unknown word why={whyNot(gap.why)} />} meta={read.more ? `${plural(read.more, 'claim')} not listed` : undefined}>
    <DataTable label="Volumes of the release" rows={read.items} columns={columns} getRowKey={item => `${item.ref.namespace ?? ''}/${item.ref.name}`} maxHeight={240} />
  </SectionCard>;
}
