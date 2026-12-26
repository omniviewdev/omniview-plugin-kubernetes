import type { KubeObject, Kustomization, Problem } from './facts';
import { entryWord } from './says';

/** The entry it is at, and its file where that is another one than the page is about. */
export const problemPlace = ({ file, field, index, line }: Problem, own: string) => [field && entryWord({ field, index }), file !== '.' && file !== own && file, line && `line ${line}`].filter(Boolean).join(' · ');
export const titleOf = ({ kind, name }: Pick<KubeObject, 'kind' | 'name'>) => `${kind}/${name}`;
/** What a kustomization is called: the end of its path, as much of it as no other one has. `above`: the rest. The top has the name of the added folder. */
export function namesOf(paths: readonly string[], top: string): ReadonlyMap<string, { readonly name: string; readonly above?: string | undefined }> {
  const ends = new Map<string, number>(), endsOf = (path: string) => { const parts = path.split('/'); return parts.map((_, at) => parts.slice(parts.length - at - 1).join('/')); };
  for (const path of paths) for (const end of endsOf(path)) ends.set(end, (ends.get(end) ?? 0) + 1);
  return new Map(paths.map(path => {
    if (path === '.') return [path, { name: top }];
    const name = endsOf(path).find(end => ends.get(end) === 1) ?? path;
    return [path, { name, above: name === path ? undefined : path.slice(0, -name.length - 1) }];
  }));
}
/** The end of a path of folders or of fields, which tells it from the others, in so many characters. A field in brackets stays whole. */
export function endOf(path: string, most: number, between: '/' | '.'): string {
  if (path.length <= most) return path;
  const parts = path.match(between === '/' ? /[^/]+/g : /(?:\[[^\]]*\]|[^.[\]])+/g) ?? [path];
  let end = parts.at(-1)!;
  for (const part of parts.slice(0, -1).reverse()) { if (part.length + end.length + 2 > most) break; end = `${part}${between}${end}`; }
  return `…${between === '/' ? '/' : ''}${end}`;
}
/** The end of the name of an object, which tells it from the others. */
export const cutName = (name: string) => name.length > 24 ? `…${name.slice(-23)}` : name;
export const roleWords = { overlay: 'Overlay', base: 'Base', component: 'Component' } as const;
export const groupWords = { overlay: 'Overlays', base: 'Bases', component: 'Components' } as const;
/** The kustomizations as a person chooses one: the overlays first. */
export const choicesOf = (items: readonly Kustomization[], top: string) => (['overlay', 'base', 'component'] as const).flatMap(role => items.filter(item => item.role === role).map(({ path }) => ({ value: path, label: path === '.' ? top : path, group: groupWords[role] })));
