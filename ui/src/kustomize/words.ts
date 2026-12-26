import type { Entry, KubeObject, Problem } from './facts';

/** What this page does not render, and Kustomize might: it asks no server, runs nothing of a folder, reads nothing outside of it and has limits. All else Kustomize refuses too. */
const ours: Readonly<Record<string, string>> = {
  remote: 'Remote base', helm: 'Helm chart', function: 'Function', wide: 'Too wide', deep: 'Too many levels',
  time: 'Took too long', memory: 'Too much memory', output: 'Too much output', objects: 'Too many objects', crash: 'Stopped',
};
export const isOurs = (code: string) => code in ours;
const words: Readonly<Record<string, string>> = {
  missing: 'Missing', unreadable: 'No access', large: 'Too large', outside: 'Outside the folder', restricted: 'Outside its kustomization', ...ours,
  cycle: 'Uses itself', kind: 'Wrong kind of base', none: 'No kustomization file', several: 'Two kustomization files', version: 'Unknown version', malformed: 'YAML not readable', field: 'Unknown field',
  target: 'No match', duplicate: 'Added twice', build: 'Does not build', unknown: 'Unknown',
};
export const problemWord = (code: string) => words[code] ?? 'Unknown';
/** The entry as a person counts it: the first one is 1. */
export const entryWord = ({ field, index }: Pick<Entry, 'field' | 'index'>) => `${field} ${index + 1}`;
/** The entry it is at, and its file where that is another one than the page is about. */
export const problemPlace = ({ file, field, index, line }: Problem, own: string) => [field && entryWord({ field, index }), file !== '.' && file !== own && file, line && `line ${line}`].filter(Boolean).join(' · ');
/** A second try can end otherwise. */
export const canRetry = (code: string) => ['time', 'memory', 'crash'].includes(code);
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
export const roleWords = { overlay: 'Overlay', base: 'Base', component: 'Component' } as const;
export const groupWords = { overlay: 'Overlays', base: 'Bases', component: 'Components' } as const;
