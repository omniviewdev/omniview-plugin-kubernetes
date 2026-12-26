import { objectKey, type Change, type FieldChange, type KubeObject } from './facts';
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

/** Those of which nobody can say whether the other one has them come last, and are none of the others. */
export function differencesOf({ added, removed, changed, unknown }: Change): readonly Difference[] {
  return [
    ...added.map((object): Difference => ({ key: `+${objectKey(object)}`, sign: 'added', object, after: object, first: true })),
    ...removed.map((object): Difference => ({ key: `-${objectKey(object)}`, sign: 'removed', object, before: object, first: true })),
    ...changed.flatMap((object): readonly Difference[] => {
      const { was, fields, more, renamed } = object, key = `~${objectKey(object)}`, moved = was && placeOf(was) !== placeOf(object) && !fields.some(({ path }) => path === 'metadata.name' || path === 'metadata.namespace');
      // Its file can be another one there, and nobody says which.
      const of = { sign: 'changed', object, before: was ?? { ...object, file: undefined }, after: object } as const;
      const lines: readonly Pick<Difference, 'field' | 'renamed' | 'more'>[] = [
        ...(renamed ? [{ renamed }] : []), ...(moved ? [{ field: { path: was.namespace === object.namespace ? 'metadata.name' : 'metadata', change: 'changed', hidden: false, from: placeOf(was), to: placeOf(object) } }] : []),
        ...fields.map(field => ({ field })), ...(more > 0 ? [{ more }] : []),
      ];
      return (lines.length ? lines : [{}]).map((line, at) => ({ ...of, ...line, key: `${key} ${at}`, first: at === 0 }));
    }),
    ...unknown.map((object, at): Difference => ({ key: `?${at} ${objectKey(object)}`, sign: 'unknown', object, first: true, ...(object.after ? { after: object } : { before: object }) })),
  ];
}
export const textOf = ({ object, field }: Difference) => [titleOf(object), object.namespace, field?.path].filter(Boolean).join(' ');
