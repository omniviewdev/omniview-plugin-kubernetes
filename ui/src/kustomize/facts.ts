import { count, each, members, texts, textOf, type Fields } from '../helm';

// What the plugin says of a folder of kustomizations. The page gets the id of a folder and never its path.

export const KUSTOMIZE_PAGE = 'kustomize';

export type FolderProblem = 'missing' | 'unreadable' | 'wide';
export type Folder = { readonly id: string; readonly name: string; readonly problem?: string | undefined };
export const foldersIn = (body: unknown): readonly Folder[] | undefined => { const fields = members(body); return fields && each(fields.folders, item => { const id = textOf(item.id); return id ? { id, name: textOf(item.name) ?? '/', problem: textOf(item.problem) } : undefined; }); };

/** Why something could not be read or built. Never a text of Kustomize, which can quote a value. */
export type Problem = { readonly code: string; readonly file: string; readonly field?: string | undefined; readonly index: number; readonly line?: number | undefined; readonly name?: string | undefined; readonly runs?: string | undefined };
const problemIn = (item: Fields): Problem | undefined => { const code = textOf(item.code); return code ? { code, file: textOf(item.file) ?? '', field: textOf(item.field), index: count(item.index), line: count(item.line) || undefined, name: textOf(item.name), runs: textOf(item.runs) } : undefined; };
const problemsIn = (fields: Fields) => each(fields.problems, problemIn);

const roles = ['overlay', 'base', 'component'] as const;
export type Role = (typeof roles)[number];
export type Kustomization = { readonly path: string; readonly file: string; readonly role: Role; readonly uses: readonly { readonly path: string }[]; readonly usedBy: readonly string[]; readonly broken: boolean; readonly problems: readonly Problem[] };
export type Tree = { readonly items: readonly Kustomization[]; readonly cut: boolean; readonly problems: readonly Problem[] };
export function treeIn(body: unknown): Tree | undefined {
  const fields = members(body);
  return fields && { cut: fields.cut === true, problems: problemsIn(fields), items: each(fields.kustomizations, item => {
    const path = textOf(item.path), role = roles.find(one => one === item.role);
    return path && role ? { path, role, file: textOf(item.file) ?? '', uses: each(item.uses, use => { const to = textOf(use.path); return to ? { path: to } : undefined; }), usedBy: texts(item.usedBy), broken: item.broken === true, problems: problemsIn(item) } : undefined;
  }) };
}

export type Entry = { readonly field: string; readonly index: number; readonly name?: string | undefined };
export const entryKey = ({ field, index }: Pick<Entry, 'field' | 'index'>) => `${field} ${index}`;
const entryIn = (item: Fields): Entry | undefined => { const field = textOf(item.field); return field ? { field, index: count(item.index), name: textOf(item.name) } : undefined; };
export type Entries = { readonly items: readonly Entry[]; readonly problems: readonly Problem[] };
export const entriesIn = (body: unknown): Entries | undefined => { const fields = members(body); return fields && { items: each(fields.entries, entryIn), problems: problemsIn(fields) }; };

export type KubeObject = { readonly apiVersion: string; readonly kind: string; readonly namespace?: string | undefined; readonly name: string; /** Kustomize puts a digest behind the name, which nobody is told. */ readonly generated: boolean; readonly file?: string | undefined; /** Which one it is of those that the file has under this name. */ readonly at?: number | undefined };
export const objectKey = ({ apiVersion, kind, namespace = '', name, file = '', at }: KubeObject) => [apiVersion, kind, namespace, name, file, ...(at ? [at] : [])].join(' ');
export const objectIn = (item: Fields): KubeObject | undefined => { const kind = textOf(item.kind), name = textOf(item.name); return kind && name ? { apiVersion: textOf(item.apiVersion) ?? '', kind, name, namespace: textOf(item.namespace), generated: item.generated === true, file: textOf(item.file), at: count(item.at) || undefined } : undefined; };
export type Objects = { readonly items: readonly KubeObject[]; readonly problems: readonly Problem[] };
export const objectsIn = (body: unknown): Objects | undefined => { const fields = members(body); return fields && { items: each(fields.objects, objectIn), problems: problemsIn(fields) }; };
export type ObjectText = { readonly text?: string | undefined; /** The files beside a live object. */ readonly files?: string | undefined; readonly hidden: number; /** What the server filled in, which the text leaves out. */ readonly defaults: number; readonly cut: boolean; readonly problems: readonly Problem[] };
export const textIn = (body: unknown): ObjectText | undefined => { const fields = members(body), object = members(fields?.object); return fields && { text: typeof object?.text === 'string' ? object.text : undefined, files: textOf(object?.files), hidden: count(object?.hidden), defaults: count(object?.defaults), cut: object?.cut === true, problems: problemsIn(fields) }; };

export type FieldChange = { readonly path: string; readonly change: string; readonly hidden: boolean; readonly from?: string | undefined; readonly to?: string | undefined; /** The program that wrote it last in a cluster, by the name it gives itself. */ readonly by?: string | undefined; /** Nobody can say whether an apply takes it away. */ readonly unsure?: boolean | undefined };
export type ChangedObject = KubeObject & { readonly was?: KubeObject | undefined; readonly fields: readonly FieldChange[]; readonly more: number; /** Only a generated name in it is another one. */ readonly renamed: boolean };
/** `unknown`: nobody can say whether these are among the others, so they are none of them. */
export type Change = { readonly added: readonly KubeObject[]; readonly removed: readonly KubeObject[]; readonly changed: readonly ChangedObject[]; readonly unknown: readonly (KubeObject & { readonly after: boolean })[]; readonly order: boolean; readonly more: number; readonly same: number; /** Those of them that name a namespace. */ readonly samePlaced: number };
const valueText = (value: unknown) => value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value);
const fieldIn = (item: Fields): FieldChange | undefined => { const path = textOf(item.path), change = textOf(item.change); return path && change ? { path, change, hidden: item.hidden === true, from: valueText(item.from), to: valueText(item.to), by: textOf(item.by), unsure: item.unsure === true || undefined } : undefined; };
export const changeIn = (fields: Fields): Change => ({
  added: each(fields.added, objectIn), removed: each(fields.removed, objectIn), order: fields.order === true, more: count(fields.more), same: count(fields.same), samePlaced: count(fields.samePlaced),
  changed: each(fields.changed, item => { const object = objectIn(item), was = members(item.was); return object && { ...object, was: was && objectIn(was), fields: each(item.fields, fieldIn), more: count(item.more), renamed: item.renamed === true }; }),
  unknown: each(fields.unknown, item => { const object = objectIn(item); return object && { ...object, after: item.side === 'after' }; }),
});

/** How one kustomization differs from another. Without two whole results there is no `change`, and nobody knows it. */
export type Comparison = { readonly change?: Change | undefined; readonly problems: readonly Problem[] };
export const comparisonIn = (body: unknown): Comparison | undefined => { const fields = members(body), change = members(fields?.change), problems = fields && problemsIn(fields); return problems && (change || problems.length) ? { problems, change: problems.length ? undefined : change && changeIn(change) } : undefined; };

/** Whether only the cluster has this field, or something in it. */
export const isMore = ({ change }: FieldChange) => change === 'onlyLive' || change === 'goes' || change === 'kept' || change === 'more';
/** An object of the files, and how the cluster has it. A state that this page does not know is no difference and no match. */
export type LiveObject = ChangedObject & { readonly state: string; readonly owner?: string | undefined };
/** `matches`: so many have all that the files say and no more. `more` were not looked at. `homeless` need a namespace that nobody named, and until then nothing was read. */
export type Live = { readonly objects: readonly LiveObject[]; readonly matches: number; readonly more: number; readonly homeless: number; readonly namespaces: readonly string[]; readonly at: string };
export type LiveAnswer = { readonly live?: Live | undefined; readonly problems: readonly Problem[] };
export const liveIn = (body: unknown): LiveAnswer | undefined => {
  const fields = members(body), live = members(fields?.live), problems = fields && problemsIn(fields);
  return problems && (live || problems.length) ? { problems, live: problems.length || !live ? undefined : {
    matches: count(live.matches), more: count(live.more), homeless: count(live.homeless), namespaces: texts(live.namespaces), at: new Date().toISOString(),
    objects: each(live.objects, item => { const object = objectIn(item); return object && { ...object, state: textOf(item.state) ?? '', owner: textOf(item.owner), fields: each(item.fields, fieldIn), more: count(item.more), renamed: item.renamed === true }; }),
  } } : undefined;
};

const states = ['changes', 'nothing', 'with', 'failed', 'alone', 'unknown'] as const;
/** What one entry does. A state that this page does not know is unknown. */
export type Step = Entry & { readonly state: (typeof states)[number]; readonly before: boolean; readonly with?: Entry | undefined; readonly change: Change };
export type Steps = { readonly items: readonly Step[]; readonly problems: readonly Problem[] };
export const stepsIn = (body: unknown): Steps | undefined => {
  const fields = members(body);
  return fields && { problems: problemsIn(fields), items: each(fields.steps, item => { const entry = entryIn(item), other = members(item.with); return entry && { ...entry, state: states.find(one => one === item.state) ?? 'unknown', before: item.before === true, with: other && entryIn(other), change: changeIn(item) }; }) };
};
