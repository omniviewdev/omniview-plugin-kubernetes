import { Link, MiddleEllipsis, ResourceGlyph, ResourceRef, Text, type LinkTarget, type VisualRef } from '@omniviewdev/kit';
import { useMemo, type ReactNode } from 'react';

import { idOf, type Connection, type Member, type Neighbour, type ObjectId, type ObjectRef, type ReleaseAct, type ReleaseFacts } from './facts';
import { glyphOf } from './objects';
import { refIn } from './operations';
import styles from './views.module.css';

// An object is told in one way: its glyph, its kind and its name, which leads to its page where it has one. In a table the kind and the name are columns of their own.

export const nodeRef = (name: string): ObjectRef => ({ group: '', kind: 'Node', name });
type Look = Pick<Connection, 'objectGlyph'>;
export const Ref = ({ connection, of, to, removed }: { readonly connection: Look; readonly of: ObjectRef; readonly to?: LinkTarget | undefined; readonly removed?: boolean | undefined }) =>
  <ResourceRef kind={of.kind} name={of.name} {...glyphOf(connection, of)} target={removed ? undefined : to} state={removed ? 'removed' : undefined} />;

export const Kind = ({ visual: { fallback = 'box', ...visual }, children }: { readonly visual: VisualRef; readonly children: ReactNode }) =>
  <span className={styles.kind}><ResourceGlyph {...visual} fallback={fallback} size={16} decorative /><span className={styles.cut} data-ov-clip="">{children}</span></span>;

export function Name({ children, to, tail }: { readonly children: string; readonly to?: LinkTarget | undefined; readonly tail?: number | undefined }) {
  const shown = <MiddleEllipsis tail={tail}>{children}</MiddleEllipsis>;
  return to ? <Link to={to}>{shown}</Link> : shown;
}

/** The name of an object where the head of its column says the kind. */
export const Named = ({ connection, of, to, tail, children = of.name }: { readonly connection: Look; readonly of: ObjectRef; readonly to?: LinkTarget | undefined; readonly tail?: number | undefined; readonly children?: string }) => <Kind visual={glyphOf(connection, of)}><Name to={to} tail={tail}>{children}</Name></Kind>;
/** An object by its id. An id that says no object stays as it is. */
export const RefIn = ({ connection, id, to }: { readonly connection: Look; readonly id: ObjectId; readonly to?: LinkTarget | undefined }) => { const ref = refIn(id); return ref ? <Ref connection={connection} of={ref} to={to} /> : id; };
/** The first of several objects, and how many more there are. */
export const Refs = ({ connection, ids, most = 2 }: { readonly connection: Look; readonly ids: readonly ObjectId[]; readonly most?: number }) => <span className={styles.facts}>{ids.slice(0, most).map(id => <RefIn key={id} connection={connection} id={id} />)}{ids.length > most && <Text tone="muted">{`+${ids.length - most}`}</Text>}</span>;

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
