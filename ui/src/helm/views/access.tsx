import { Badge, DataTable, IconButton, MiddleEllipsis, SectionCard, Sheet, Stack, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { useWidth } from './collection';
import { valueOf, whyNot, type Entry, type EntryAddress, type Member, type ReleaseAct, type ReleaseFacts, type Way } from './facts';
import { CopyRequest, Unknown, Unread, Word } from './parts';
import { accessRequest, amount, lastSeen } from './words';

/** Copies an address, and says that it did. */
function CopyAddress({ address, copy }: { readonly address: string; readonly copy: ReleaseAct['copy'] }) {
  const [said, say] = useState<string>();
  return <IconButton icon={said === 'Copied' ? 'check' : 'copy'} size="row" label={said ?? `Copy ${address}`} onClick={() => { void copy(address).then(() => { say('Copied'); }, () => { say('Copy failed'); }); }} />;
}

/** The addresses of one entry with their paths, for as long as a person looks at them. A pattern stands for many addresses, and has no copy. */
export function Addresses({ items, copy, onClose }: { readonly items: readonly EntryAddress[]; readonly copy: ReleaseAct['copy']; readonly onClose: () => void }) {
  const columns = useMemo((): readonly DataTableColumn<EntryAddress>[] => [
    { id: 'address', header: 'Address', fit: 'id', text: item => item.address, cell: item => item.address },
    { id: 'copy', header: 'Copy', hideHeader: true, fit: 'fixed', width: 40, cell: item => item.whole && <CopyAddress address={item.address} copy={copy} /> },
  ], [copy]);
  return <Sheet title="Addresses" icon="globe" onClose={onClose}><DataTable label="Addresses" rows={items} columns={columns} getRowKey={item => item.address} maxHeight={320} /></Sheet>;
}

const leads = ({ ref }: Member) => ref.kind === 'Service' || ref.kind === 'Ingress';

const placeOf = ({ namespace, name, at }: Entry) => `${namespace}/${name} ${at.host} ${at.service} ${at.port}`;
/** Every answer about the release has its entries anew. */
const isSame = (one: Entry | undefined, other: Entry) => one !== undefined && placeOf(one) === placeOf(other);
/** Where the card is narrower, the hosts need the room. A press on the copy lists the paths. */
const ROOMY = 500;
function Ways({ ways, act, stale }: { readonly ways: readonly Way[]; readonly act: ReleaseAct; readonly stale: boolean }) {
  const { copy, copyEntry, copied, forward, working } = act;
  const [frame, width = ROOMY] = useWidth(), roomy = width >= ROOMY;
  const columns = useMemo((): readonly DataTableColumn<Way>[] => [
    { id: 'address', header: 'Address', fit: 'id', text: way => way.address, cell: way => <Stack direction="row" align="center" gap={4}>{way.secure && <Badge icon="lock" label="TLS" />}<span>{way.address}</span>{roomy && way.paths && <Text tone="muted">{`${way.paths} paths`}</Text>}</Stack> },
    { id: 'to', header: 'Leads to', fit: 'fixed', width: roomy ? 120 : 94, text: way => way.to, cell: way => <MiddleEllipsis tail={6}>{way.to}</MiddleEllipsis> },
    { id: 'ready', header: 'Pods', fit: 'fixed', width: ways.some(way => way.state && !/^\d/.test(way.state.label)) ? 108 + (stale ? 44 : 0) : stale ? 96 : 64, cell: way => way.state ? <Word face={stale ? lastSeen(way.state.label) : way.state} /> : way.unread ? <Unknown why={way.unread} /> : '' },
    ...(forward && ways.some(way => way.forward) ? [{ id: 'forward', header: 'Forward', hideHeader: true, fit: 'fixed', width: 40, cell: way => way.forward
      && <IconButton icon="cable" size="row" label={`Forward ${way.address}…`} disabledReason={stale ? 'Not live' : working && 'Not done yet'} onClick={() => { forward(way.forward!); }} /> } satisfies DataTableColumn<Way>] : []),
    { id: 'copy', header: 'Copy', hideHeader: true, fit: 'fixed', width: 40, cell: ({ address, copies, entry }) => copies ? <CopyAddress address={copies} copy={copy} />
      : entry && copyEntry && <IconButton icon={isSame(copied, entry) ? 'check' : 'copy'} size="row" label={isSame(copied, entry) ? 'Copied' : `Copy ${address}`} disabledReason={working && 'Not done yet'} onClick={() => { copyEntry(entry); }} /> },
  ], [ways, copy, copyEntry, copied, forward, stale, working, roomy]);
  return <div ref={frame}><DataTable label="Access" rows={ways} columns={columns} getRowKey={way => way.id} maxHeight={164} /></div>;
}
/** The addresses of a release. None of them was asked whether it answers. */
export function AccessCard({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { access, connection, members } = facts, { copy } = act;
  const ask = (needs: string) => <CopyRequest copy={copy} text={accessRequest(connection.label, needs, 'It shows where the release is reached.')} />;
  const read = valueOf(access);
  if (!read) {
    // A release that states no address has no card, and of one that nothing was read of the state of the release says so already.
    if (access.state !== 'denied' || !members.some(leads)) return null;
    return <Unread title="Access" why={whyNot(access)}>{ask(access.needs)}</Unread>;
  }
  if (!read.ways.length) return null;
  return <SectionCard title="Access" count={read.ways.length + read.more} meta={read.more ? `${amount(read.ways.length)} listed` : undefined}
    actions={read.gap && <><Unknown word why={whyNot(read.gap)} />{read.gap.state === 'denied' && ask(read.gap.needs)}</>}>
    <Ways ways={read.ways} act={act} stale={access.state === 'stale'} />
  </SectionCard>;
}
