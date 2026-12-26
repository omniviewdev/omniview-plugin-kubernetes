import type { TreeNode } from '@omniviewdev/kit';

import type { Kustomization, Role } from './facts';
import { endOf, groupWords, isOurs, namesOf, roleWords } from './words';

export type Node = TreeNode & { readonly path?: string | undefined; readonly children?: readonly Node[] };
const order: readonly Role[] = ['overlay', 'base', 'component'], glyphs = { overlay: 'layers', base: 'box', component: 'puzzle' } as const;
export const groupId = (role: Role) => `:${role}`;
const between = '>', chainOf = (id: string) => id.split(between);
/** The place of a kustomization in its own group, where it stands once. */
export const placeOf = ({ role, path }: Pick<Kustomization, 'role' | 'path'>) => `${groupId(role)}${between}${path}`;

export type Standing = 'broken' | 'unrendered';
/** Which ones have no result: `broken` where Kustomize refuses it too, there or in what it uses, and `unrendered` where only this page does not render it. */
export function standingsOf(items: readonly Kustomization[]): ReadonlyMap<string, Standing> {
  const known = new Map(items.map(item => [item.path, item])), out = new Map<string, Standing>();
  for (const item of items) {
    if (!item.broken) continue;
    const seen = new Set([item.path]), codes: string[] = [];
    for (const path of seen) { const one = known.get(path); codes.push(...one?.problems.map(({ code }) => code) ?? []); for (const use of one?.uses ?? []) seen.add(use.path); }
    out.set(item.path, codes.length > 0 && codes.every(isOurs) ? 'unrendered' : 'broken');
  }
  return out;
}
export const standingFaces = { broken: { role: 'error', label: 'Broken' }, unrendered: { role: 'attention', label: 'Not rendered' } } as const;
/** So many characters fit into a row. The name stays whole for as long as there is any of the path to leave out. */
const ROOM = 28;

/**
 * The three groups, and under each kustomization what it uses. A base that many use stands under each of them, so a folder can have more places than kustomizations by far: only what is open is made, and one level below it.
 * With words to look for it is a list of what fits.
 */
export function nodesOf(items: readonly Kustomization[], open: ReadonlySet<string>, top: string, words = ''): readonly Node[] {
  const known = new Map(items.map(item => [item.path, item])), names = namesOf(items.map(({ path }) => path), top), standings = standingsOf(items), wanted = words.trim().toLowerCase();
  const node = (item: Kustomization, above: string, own: boolean, deep: boolean): Node => {
    const id = `${above}${between}${item.path}`, { name, above: folder } = names.get(item.path)!, standing = standings.get(item.path), room = ROOM - name.length - 2 * chainOf(above).length - (standing ? 3 : 0), chain = chainOf(above);
    const uses = wanted ? [] : item.uses.flatMap(({ path }) => { const used = known.get(path); return used && path !== item.path && !chain.includes(path) ? [used] : []; });
    return {
      id, label: name, path: item.path, visual: { fallback: glyphs[item.role] }, detail: !own ? roleWords[item.role] : folder && room > 5 ? endOf(folder, room, '/') : undefined, count: own && item.role !== 'overlay' && item.usedBy.length ? item.usedBy.length : undefined,
      status: standing && standingFaces[standing], children: deep && uses.length ? uses.map(used => node(used, id, false, open.has(id))) : undefined,
    };
  };
  return order.flatMap(role => {
    const own = items.filter(item => item.role === role && (!wanted || item.path.toLowerCase().includes(wanted)));
    return own.length ? [{ id: groupId(role), label: groupWords[role], emphasis: 'strong' as const, count: own.length, children: own.map(item => node(item, groupId(role), true, true)) }] : [];
  });
}
