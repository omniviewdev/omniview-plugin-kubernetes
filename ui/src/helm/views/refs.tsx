import { Link, MiddleEllipsis, ResourceGlyph, ResourceRef, type LinkTarget, type VisualRef } from '@omniviewdev/kit';
import { useMemo, type ReactNode } from 'react';

import type { Connection, Member, Neighbour, ObjectId, ObjectRef, ReleaseAct, ReleaseFacts } from './facts';
import { glyphOf } from './objects';
import styles from './views.module.css';

// An object is told in one way: its glyph, its kind and its name, which leads to its page where it has one. In a table the kind and the name are columns of their own.

export const Ref = ({ connection, of, to, removed }: { readonly connection: Connection; readonly of: ObjectRef; readonly to?: LinkTarget | undefined; readonly removed?: boolean | undefined }) =>
  <ResourceRef kind={of.kind} name={of.name} {...glyphOf(connection, of)} target={removed ? undefined : to} state={removed ? 'removed' : undefined} />;

export const Kind = ({ visual: { fallback = 'box', ...visual }, children }: { readonly visual: VisualRef; readonly children: ReactNode }) =>
  <span className={styles.kind}><ResourceGlyph {...visual} fallback={fallback} size={16} decorative /><span className={styles.cut} data-ov-clip="">{children}</span></span>;

export function Name({ children, to, tail }: { readonly children: string; readonly to?: LinkTarget | undefined; readonly tail?: number | undefined }) {
  const shown = <MiddleEllipsis tail={tail}>{children}</MiddleEllipsis>;
  return to ? <Link to={to}>{shown}</Link> : shown;
}

/** The page of an object by what the views call it. */
export type LinkOf = (id: ObjectId | undefined) => LinkTarget | undefined;
export function useLinks({ members, neighbours }: Pick<ReleaseFacts, 'members' | 'neighbours'>, { link: { object } }: ReleaseAct): LinkOf {
  return useMemo(() => {
    const byId = new Map<ObjectId, Member | Neighbour>([...neighbours, ...members].map(item => [item.id, item]));
    return id => { const item = id === undefined ? undefined : byId.get(id); return item && object?.(item); };
  }, [members, neighbours, object]);
}
