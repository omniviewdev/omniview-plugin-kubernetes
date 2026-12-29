import { Chip, Link, MiddleEllipsis, ResourceGlyph, ResourceRef, Text, tip, type LinkTarget, type VisualRef } from '@omniviewdev/kit';
import { useMemo, type CSSProperties, type ReactNode } from 'react';

import { idOf, type Connection, type Member, type Neighbour, type ObjectId, type ObjectRef, type ReleaseAct, type ReleaseFacts, type ReleaseName } from './facts';
import { awayIn, glyphOf, NAME_END, wordRoom } from './objects';
import { refIn } from './operations';
import styles from './views.module.css';

// An object is told in one way: its glyph, its kind and its name, which leads to its page where it has one. In a table the kind and the name are columns of their own.

export const nodeRef = (name: string): ObjectRef => ({ group: '', kind: 'Node', name });
type Look = Pick<Connection, 'objectGlyph'>;
const Chipped = ({ namespace }: { readonly namespace: string }) => <Chip size="small" tip={`Namespace ${namespace}`}>{namespace}</Chip>;
/** An object that is told in a line, and its namespace where that is not the one of the release, `home`. In a table of names it is `Placed`. */
export const Away = ({ of, home, children }: { readonly of: ObjectRef; readonly home: ReleaseName | undefined; readonly children: ReactNode }) => {
  const namespace = home && awayIn(of, home);
  return namespace ? <span className={styles.away}>{children}<span className={styles.where}><Chipped namespace={namespace} /></span></span> : children;
};
export const Ref = ({ connection, of, to, removed, home }: { readonly connection: Look; readonly of: ObjectRef; readonly to?: LinkTarget | undefined; readonly removed?: boolean | undefined; readonly home?: ReleaseName | undefined }) =>
  <Away of={of} home={home}><ResourceRef kind={of.kind} name={of.name} tail={home && NAME_END} {...glyphOf(connection, of)} target={removed ? undefined : to} state={removed ? 'removed' : undefined} /></Away>;

export const Kind = ({ visual: { fallback = 'box', ...visual }, children }: { readonly visual: VisualRef; readonly children: ReactNode }) =>
  <span className={styles.kind}><ResourceGlyph {...visual} fallback={fallback} size={16} decorative /><span className={styles.cut} data-ov-clip="">{children}</span></span>;

export function Name({ children, to, tail }: { readonly children: string; readonly to?: LinkTarget | undefined; readonly tail?: number | undefined }) {
  const shown = <MiddleEllipsis tail={tail}>{children}</MiddleEllipsis>;
  return to ? <Link to={to}>{shown}</Link> : shown;
}

/** The room of a word in the unit its cell is drawn in. */
const ems = (word: string) => `${wordRoom(word, 1) / 13}em`;
/** A name and the namespace beside it, which gives way first. `stem`: what gives way of the name. `kind`: it is drawn before the name, after its glyph; empty for the glyph alone. `said`: the tip where parts of it are cut. */
export const Placed = ({ name, stem = '', kind, said, namespace, strong, children }: { readonly name: string; readonly stem?: string | undefined; readonly kind?: string | undefined; readonly said?: string | undefined; readonly namespace: string | undefined; readonly strong?: boolean | undefined; readonly children: ReactNode }) =>
  <div className={styles.measured} {...said && tip(said)}><span className={styles.named} data-strong={strong ? '' : undefined} style={{ '--whole': ems(name), '--rest': ems(stem && name.startsWith(stem) ? `…${name.slice(stem.length)}` : name), '--ahead': kind !== undefined ? `calc(24px + ${ems(kind)})` : '0px' } as CSSProperties}>
    {children}{namespace && <span className={styles.place}><Chipped namespace={namespace} /></span>}</span></div>;

/** The name of an object where the head of its column says the kind. */
export const Named = ({ connection, of, to, tail, children = of.name }: { readonly connection: Look; readonly of: ObjectRef; readonly to?: LinkTarget | undefined; readonly tail?: number | undefined; readonly children?: string }) => <Kind visual={glyphOf(connection, of)}><Name to={to} tail={tail}>{children}</Name></Kind>;
/** An object by its id. An id that says no object stays as it is. */
export const RefIn = ({ connection, id, to, home }: { readonly connection: Look; readonly id: ObjectId; readonly to?: LinkTarget | undefined; readonly home?: ReleaseName | undefined }) => { const ref = refIn(id); return ref ? <Ref connection={connection} of={ref} to={to} home={home} /> : id; };
/** The first of several objects, and how many more there are. */
export const Refs = ({ connection, ids, most = 2, home }: { readonly connection: Look; readonly ids: readonly ObjectId[]; readonly most?: number; readonly home?: ReleaseName | undefined }) => <span className={styles.facts}>{ids.slice(0, most).map(id => <RefIn key={id} connection={connection} id={id} home={home} />)}{ids.length > most && <Text tone="muted">{`+${ids.length - most}`}</Text>}</span>;

/** The page of an object that is none of the release: a node, or a claim that a controller made. */
export const linkTo = ({ link: { object } }: Pick<ReleaseAct, 'link'>, ref: ObjectRef) => object?.({ id: idOf(ref), ref, relation: 'manifest', live: { state: 'unknown', reason: 'Not read' } });

/** The page of an object by what the views call it. */
export type LinkOf = (id: ObjectId | undefined) => LinkTarget | undefined;
export function useLinks({ members, neighbours }: Pick<ReleaseFacts, 'members' | 'neighbours'>, { link: { object } }: ReleaseAct): LinkOf {
  return useMemo(() => {
    const byId = new Map<ObjectId, Member | Neighbour>([...neighbours, ...members].map(item => [item.id, item]));
    return id => { const item = id === undefined ? undefined : byId.get(id); return item && object?.(item); };
  }, [members, neighbours, object]);
}
