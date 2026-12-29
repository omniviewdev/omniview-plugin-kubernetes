import { FieldPath, MiddleEllipsis, MissingValue, ResourceRef, Text, type DataTableColumn, type LinkTarget } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { useTextScale } from './collection';
import { valueOf, type Connection, type Member, type ObjectRef, type ReleaseAct, type ReleaseFacts, type ReleaseName, type Shown } from './facts';
import { awayOf, glyphOf, isPod, NAME_END, nameLines, podTail, shownText, stateOf, stateRoom, stateWidth, stepOf, titleOf, verdictOf, withPlace, wordRoom } from './objects';
import { Masked, Word } from './parts';
import { Kind, Placed, Ref } from './refs';
import styles from './views.module.css';
import { type Face } from './words';

const severity: Partial<Record<Face['role'], number>> = { error: 0, attention: 1, progress: 2 };

const kindOrder = { controller: 0, manifest: 1, hook: 2 } as const;

/** Attention first. A Pod that says why comes before the objects above it. Where nothing is wrong, what runs Pods comes first. */
export const bySeverity = (members: readonly Member[]) => members.map((member, index) => ({ member, index, rank: severity[verdictOf(member)] ?? 3 }))
  .sort((a, b) => a.rank - b.rank || (a.rank < 3 ? kindOrder[a.member.relation] - kindOrder[b.member.relation] : Number(a.member.relation === 'hook') - Number(b.member.relation === 'hook') || stepOf(a.member.ref) - stepOf(b.member.ref)) || a.index - b.index).map(({ member }) => member);

/** The objects of the manifest that are the release's own, attention first: what something can be asked of from its page. One of another release, one without its marks and one that nobody could read are none of them. */
export const ownObjects = (members: readonly Member[], able: (ref: ObjectRef) => unknown) => bySeverity(members.filter(item => item.relation === 'manifest' && able(item.ref) && valueOf(item.live)?.owned === true));

/** `labelled`: the namespace stands beside the name where it is not the one of the release. A column of its own says it too. */
export function resourceColumn(act: ReleaseAct, facts: Pick<ReleaseFacts, 'connection' | 'release'>, scale: number, labelled = true): DataTableColumn<Member> {
  const labelOf = (member: Member) => labelled ? awayOf(member, facts) : undefined;
  return {
    id: 'resource', header: 'Resource', fit: 'id', lead: 24, stem: `${facts.release.name}-`, sortKey: member => titleOf(member.ref), 
    // The name alone, by which the shared start is judged. Each row says the room of its own kind, also one that is not in view.
    text: member => nameLines(member.ref.name, labelOf(member), scale, wordRoom(member.ref.kind, scale)),
    cell: member => <Placed name={member.ref.name} stem={`${facts.release.name}-`} kind={member.ref.kind} said={titleOf(member.ref)} namespace={labelOf(member)}><ResourceRef kind={member.ref.kind} name={member.ref.name} tail={isPod(member.ref) ? podTail() : NAME_END} {...glyphOf(facts.connection, member.ref)} target={act.link.object?.(member)}
      state={member.relation === 'hook' && member.live.state === 'absent' && member.hook.status !== 'Not run' ? 'removed' : undefined} /></Placed>,
  };
}

/** The room of the states. It grows for a longer one and stays so, so that no column moves back and forth while objects change. */
export function useStateRoom(members: readonly Member[]) {
  const scale = useTextScale(), need = useMemo(() => stateRoom(members, scale), [members, scale]), [held, hold] = useState({ scale, room: need });
  if (held.scale !== scale || held.room < need) hold({ scale, room: need });
  return stateWidth(members, held.scale === scale ? Math.max(held.room, need) : need);
}
export const stateColumn = (width: number): DataTableColumn<Member> => ({
  id: 'state', header: 'Status', fit: 'fixed', width, sortKey: member => stateOf(member).label,
  // Present, Minimum 2 or an address are facts without a verdict. A glyph on them would say nothing.
  cell: member => { const face = stateOf(member); return face.role === 'info' ? <MiddleEllipsis tail={0}>{face.label}</MiddleEllipsis> : <Word face={face} />; },
});

/** What a row of differences is about. `label`: the same in words, for a button and a screen reader. `pair`: an object that has another name on each side. `note`: what is said of the places that are not named. */
export type Differing = { readonly label: string; readonly ref?: ObjectRef | undefined; readonly pair?: readonly [string, string] | undefined; readonly hook?: boolean | undefined; readonly path: string; readonly note?: string | undefined };
/** The object of a row of differences, and the place in it. `home`: the release, where all are of one. */
export const fieldColumn = <T extends Differing>(connection: Pick<Connection, 'objectGlyph'>, linkOf?: (row: T) => LinkTarget | undefined, home?: ReleaseName): DataTableColumn<T> => ({
  id: 'field', header: 'Object and field', fit: 'id', lead: 22, text: ({ label, ref, path }) => { const said = ref ? withPlace(label, ref, home) : label; return said.length > path.length ? said : path; },
  cell: row => { const { label, ref, pair, hook, path, note } = row; return <>
    <div className={styles.about}>{!ref ? label : pair ? <><Kind visual={glyphOf(connection, ref)}>{ref.kind}</Kind><MiddleEllipsis>{pair[0]}</MiddleEllipsis><span>/</span><MiddleEllipsis>{pair[1]}</MiddleEllipsis></> : <Ref connection={connection} of={ref} to={linkOf?.(row)} home={home} />}{hook && <Text tone="muted">hook</Text>}</div>
    {path ? <FieldPath path={path} /> : note && <Text variant="caption" tone="muted">{note}</Text>}</>; },
});
/** One side of such a row: a value, one that is withheld, none, or a word about the place. */
export type Side = Shown | { readonly word: string } | undefined;
export const word = (text: string): Side => ({ word: text });
/** The mark of a withheld value takes the room of a short text. */
export const sideText = (side: Side) => side === undefined ? '' : 'word' in side ? side.word : shownText(side, '••••');
export function SideCell({ side, strong }: { readonly side: Side; readonly strong?: boolean }) {
  if (side === undefined) return <MissingValue name="Not set" />;
  if ('word' in side) return side.word;
  return side.masked ? <Masked /> : side.text ? <span className={styles.code} data-strong={strong || undefined}>{side.text}</span> : <MissingValue name="Empty" />;
}
export const sideColumn = <T,>(id: string, header: string, read: (row: T) => Side, strong = false): DataTableColumn<T> =>
  ({ id, header, fit: 'flex', text: row => sideText(read(row)), cell: row => <SideCell side={read(row)} strong={strong} /> });

/** The images on both sides of a step: of the same place in a registry only the names are said. */
export function imagesOf<T extends string | undefined>(from: T, to: T): readonly [T, T] {
  const at = (image: T) => image?.slice(0, image.lastIndexOf('/') + 1);
  return from && to && at(from) === at(to) ? [from.slice(at(from)!.length) as T, to.slice(at(to)!.length) as T] : [from, to];
}
export const isImage = (path: string) => /(?:^|\.)image$/.test(path);
/** An image is cut in front of its name, and its tag stays whole. */
export const ImageName = ({ children }: { readonly children: string }) => <MiddleEllipsis tail={Math.min(children.length, Math.max(children.length - children.lastIndexOf('/') - 1, 12), 48)}>{children}</MiddleEllipsis>;

/** Nothing is known of the present state of any member, so a column for it would hold one repeated word. */
export const hasState = (members: readonly Member[]) => members.some(item => item.relation === 'hook' || item.live.state !== 'unknown' || item.live.word !== undefined);
