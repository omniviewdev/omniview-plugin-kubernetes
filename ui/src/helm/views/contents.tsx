import { MiddleEllipsis, MissingValue, ResourceRef, type DataTableColumn } from '@omniviewdev/kit';

import { valueOf, type Connection, type Member, type ObjectRef, type ReleaseAct, type Shown } from './facts';
import { glyphOf, shownText, stateOf, stepOf, stateWidth, titleOf, verdictOf } from './objects';
import { Masked, Word } from './parts';
import styles from './views.module.css';
import { type Face } from './words';

const severity: Partial<Record<Face['role'], number>> = { error: 0, attention: 1, progress: 2 };

const kindOrder = { controller: 0, manifest: 1, hook: 2 } as const;

/** Attention first. A Pod that says why comes before the objects above it. Where nothing is wrong, what runs Pods comes first. */
export const bySeverity = (members: readonly Member[]) => members.map((member, index) => ({ member, index, rank: severity[verdictOf(member)] ?? 3 }))
  .sort((a, b) => a.rank - b.rank || (a.rank < 3 ? kindOrder[a.member.relation] - kindOrder[b.member.relation] : Number(a.member.relation === 'hook') - Number(b.member.relation === 'hook') || stepOf(a.member.ref) - stepOf(b.member.ref)) || a.index - b.index).map(({ member }) => member);

/** The objects of the manifest that are the release's own, attention first: what something can be asked of from its page. One of another release, one without its marks and one that nobody could read are none of them. */
export const ownObjects = (members: readonly Member[], able: (ref: ObjectRef) => unknown) => bySeverity(members.filter(item => item.relation === 'manifest' && able(item.ref) && valueOf(item.live)?.owned === true));

export const resourceColumn = (act: ReleaseAct, connection: Connection): DataTableColumn<Member> => ({
  id: 'resource', header: 'Resource', fit: 'id', lead: 24, sortKey: member => titleOf(member.ref), text: member => titleOf(member.ref),
  cell: member => <ResourceRef kind={member.ref.kind} name={member.ref.name} {...glyphOf(connection, member.ref)} target={act.link.object?.(member)}
    state={member.relation === 'hook' && member.live.state === 'absent' && member.hook.status !== 'Not run' ? 'removed' : undefined} />,
});

export const stateColumn = (members: readonly Member[]): DataTableColumn<Member> => ({
  id: 'state', header: 'Status', fit: 'fixed', width: stateWidth(members, 196), sortKey: member => stateOf(member).label,
  // Present, Minimum 2 or an address are facts without a verdict. A glyph on them would say nothing.
  cell: member => { const face = stateOf(member); return face.role === 'info' ? <MiddleEllipsis tail={0}>{face.label}</MiddleEllipsis> : <Word face={face} />; },
});

/** The object of a row of differences, and the place in it. */
export const fieldColumn = <T extends { readonly label: string; readonly pair?: readonly [string, string, string] | undefined; readonly path: string }>(): DataTableColumn<T> => ({
  id: 'field', header: 'Object and field', fit: 'id', text: ({ label, path }) => label.length > path.length ? label : path,
  cell: ({ label, pair, path }) => <>{pair ? <div className={styles.pair}><span>{`${pair[0]} `}</span><MiddleEllipsis>{pair[1]}</MiddleEllipsis><span>{' / '}</span><MiddleEllipsis>{pair[2]}</MiddleEllipsis></div> : <div>{label}</div>}{path && <div className={styles.path}>{path.replace('spec.template.spec.', '')}</div>}</>,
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
