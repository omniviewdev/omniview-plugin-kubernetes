import { ResourceRef, type DataTableColumn } from '@omniviewdev/kit';

import type { Connection, Member, ReleaseAct } from './facts';
import { glyphOf, stateOf, stepOf, stateWidth, titleOf } from './objects';
import { Word } from './parts';
import { type Face } from './words';

const severity: Partial<Record<Face['role'], number>> = { error: 0, attention: 1, progress: 2 };

const kindOrder = { controller: 0, manifest: 1, hook: 2 } as const;

/** Attention first. A Pod that says why comes before the objects above it. Where nothing is wrong, what runs Pods comes first. */
export const bySeverity = (members: readonly Member[]) => members.map((member, index) => ({ member, index, rank: severity[stateOf(member).role] ?? 3 }))
  .sort((a, b) => a.rank - b.rank || (a.rank < 3 ? kindOrder[a.member.relation] - kindOrder[b.member.relation] : Number(a.member.relation === 'hook') - Number(b.member.relation === 'hook') || stepOf(a.member.ref) - stepOf(b.member.ref)) || a.index - b.index).map(({ member }) => member);

export const resourceColumn = (act: ReleaseAct, connection: Connection): DataTableColumn<Member> => ({
  id: 'resource', header: 'Resource', fit: 'id', lead: 24, sortKey: member => titleOf(member.ref), text: member => titleOf(member.ref),
  cell: member => <ResourceRef kind={member.ref.kind} name={member.ref.name} {...glyphOf(connection, member.ref)} target={act.link.object?.(member)}
    state={member.relation === 'hook' && member.live.state === 'absent' && member.hook.status !== 'Not run' ? 'removed' : undefined} />,
});

export const stateColumn = (members: readonly Member[]): DataTableColumn<Member> => ({
  id: 'state', header: 'Status', fit: 'fixed', width: stateWidth(members, 196), sortKey: member => stateOf(member).label,
  // Present, Minimum 2 or an address are facts without a verdict. A glyph on them would say nothing.
  cell: member => { const face = stateOf(member); return face.role === 'info' ? face.label : <Word face={face} />; },
});

/** Nothing is known of the present state of any member, so a column for it would hold one repeated word. */
export const hasState = (members: readonly Member[]) => members.some(item => item.relation === 'hook' || item.live.state !== 'unknown' || item.live.word !== undefined);
