import { objectKey, type Change, type ChangedObject, type FieldChange, type KubeObject } from './facts';
import { titleOf } from './words';

/** One line of a comparison: an object, or one of its fields. */
export type Difference = {
  readonly key: string; readonly sign: 'added' | 'removed' | 'changed' | 'unknown'; readonly object: KubeObject;
  /** The object in each of the two, where it is in that one. */
  readonly before?: KubeObject | undefined; readonly after?: KubeObject | undefined;
  /** The first line of an object says which one it is. */
  readonly first: boolean; readonly field?: FieldChange | undefined; readonly renamed?: boolean; readonly more?: number;
};
const placeOf = ({ namespace, name }: KubeObject) => [namespace, name].filter(Boolean).join('/');

const NAMESPACE = 'metadata.namespace', placed = ({ fields }: ChangedObject) => fields.find(({ path, hidden }) => path === NAMESPACE && !hidden);
export type Moved = { readonly from?: string | undefined; readonly to?: string | undefined; /** So many objects are in the other namespace. */ readonly count: number };
/**
 * The one namespace for another one that all objects have which name one on both sides. It is said once then, and not at each of them. One object that is the same, or goes
 * elsewhere, or is not in the list, and it is said at each: that one is what a person looks for. An object that names none on either side, such as a definition, has none to change.
 */
function movedIn({ changed, samePlaced, more }: Change): Moved | undefined {
  const objects = changed.filter(object => object.namespace || object.was?.namespace), first = objects[0] && placed(objects[0]);
  return first && objects.length > 1 && !samePlaced && !more && first.from !== undefined && first.to !== undefined && objects.every(object => { const field = placed(object); return field?.from === first.from && field?.to === first.to; }) ? { from: first.from, to: first.to, count: objects.length } : undefined;
}
/** Nothing else differs in it: not its name, not a generated name in it, and no field, told or not. */
const onlyMoved = (object: ChangedObject) => object.fields.length === 1 && !object.more && !object.renamed && (!object.was || (object.was.name === object.name && object.was.apiVersion === object.apiVersion && object.was.kind === object.kind && object.was.generated === object.generated));
/** What two results differ in, with what all of them have in common taken out. `alike`: so many differ in the namespace alone. They are not the same. */
export function told(change: Change): { readonly moved?: Moved | undefined; readonly alike: number; readonly change: Change; readonly rows: readonly Difference[] } {
  const moved = movedIn(change);
  if (!moved) return { alike: 0, change, rows: differencesOf(change, false) };
  const changed = change.changed.filter(object => !placed(object) || !onlyMoved(object)), rest = { ...change, changed };
  return { moved, alike: change.changed.length - changed.length, change: rest, rows: differencesOf(rest, true) };
}

/** Those of which nobody can say whether the other one has them come last, and are none of the others. `apart`: the namespace is said for all of them together. */
function differencesOf({ added, removed, changed, unknown }: Change, apart: boolean): readonly Difference[] {
  return [
    ...added.map((object): Difference => ({ key: `+${objectKey(object)}`, sign: 'added', object, after: object, first: true })),
    ...removed.map((object): Difference => ({ key: `-${objectKey(object)}`, sign: 'removed', object, before: object, first: true })),
    ...changed.flatMap((object): readonly Difference[] => {
      const { was, more } = object, renamed = object.renamed || (was !== undefined && was.generated !== object.generated), fields = apart ? object.fields.filter(({ path }) => path !== NAMESPACE) : object.fields, key = `~${objectKey(object)}`, here = apart || was?.namespace === object.namespace;
      const moved = was && (here ? was.name !== object.name : placeOf(was) !== placeOf(object)) && !fields.some(({ path }) => path === 'metadata.name' || path === NAMESPACE);
      // Its file can be another one there, and nobody says which.
      const of = { sign: 'changed', object, before: was ?? { ...object, file: undefined, at: undefined }, after: object } as const;
      const lines: readonly Pick<Difference, 'field' | 'renamed' | 'more'>[] = [
        ...(renamed ? [{ renamed }] : []), ...(moved ? [{ field: { path: here ? 'metadata.name' : 'metadata', change: 'changed', hidden: false, from: here ? was.name : placeOf(was), to: here ? object.name : placeOf(object) } }] : []),
        ...fields.map(field => ({ field })), ...(more > 0 ? [{ more }] : []),
      ];
      return (lines.length ? lines : [{}]).map((line, at) => ({ ...of, ...line, key: `${key} ${at}`, first: at === 0 }));
    }),
    ...unknown.map((object, at): Difference => ({ key: `?${at} ${objectKey(object)}`, sign: 'unknown', object, first: true, ...(object.after ? { after: object } : { before: object }) })),
  ];
}
export const textOf = ({ object, field }: Difference) => [titleOf(object), object.namespace, field?.path].filter(Boolean).join(' ');
