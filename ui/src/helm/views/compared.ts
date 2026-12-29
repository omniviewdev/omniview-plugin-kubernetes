import { valueOf, type ChangedObject, type ChangeSet, type Params, type ReleaseFacts, type StoredObject } from './facts';
import { rev } from './words';

/** Whether somebody looked into both records, place by place. */
export const hasPlaces = ({ values, objects }: ChangeSet) => !!valueOf(values)?.places || !!(objects && valueOf(objects)?.listed.some(({ places }) => places));

/** How many hooks differ. */
export const hooksOf = ({ hooks }: { readonly hooks?: { readonly added: number; readonly removed: number; readonly differs: number } | undefined }) => hooks ? hooks.added + hooks.removed + hooks.differs : 0;
/** Every part of both records was compared, and nothing in them differs. A part that is unknown, or that names no object, is no such answer. */
export function isSame({ values, objects, withheld, fields, notes }: ChangeSet) {
  const settings = valueOf(values)?.settings, found = objects && valueOf(objects);
  return !withheld && !notes && fields.length === 0 && settings === 0 && !!found && !found.unidentified && found.added + found.removed + found.differs + hooksOf(found) === 0;
}

/** The two revisions that the parameters of the page put side by side: a chosen one, or the newest, and the one that it is compared with. `any`: any older or newer one can be asked for. */
export function pairOf({ revisions: { items }, head }: ReleaseFacts, params: Params, any: boolean) {
  const find = (key: string | undefined) => items.find(item => rev(item.number) === key);
  const shown = find(params.to) ?? head, own = valueOf(shown.change);
  const chosen = find(params.from);
  // A person compares neighbours. What a revision did is told against what the cluster had.
  const from = any ? chosen && chosen !== shown ? chosen : items.find(item => item.number < shown.number) : items.find(item => item.number === own?.against);
  return { shown, from };
}

/** Which stored text the parameters of the page ask for: one object of one revision, or the same object in two. */
export type AskedText = {
  readonly objects: readonly StoredObject[]; readonly chosen: StoredObject; readonly missing?: undefined; /** No revision has the text yet: a plan has it. */ readonly planned?: true | undefined; readonly changed?: ChangedObject | undefined; readonly before?: number | undefined; readonly after?: number | undefined;
} | {
  /** Why the object that was asked for is not in them, in a few words. No other object stands in for it. */
  readonly missing: string; readonly planned?: undefined; readonly chosen?: undefined; readonly before?: undefined; readonly after?: undefined;
};

/** `diff` in the parameters: the object as both compared revisions hold it. */
export function askedText({ members, coverage }: ReleaseFacts, params: Params, compared?: { readonly to: number; readonly change: ChangeSet | undefined }): AskedText | undefined {
  if (params.sheet !== 'manifest') return undefined;
  if (params.diff) {
    const listed = compared?.change?.objects && valueOf(compared.change.objects)?.listed;
    if (!compared?.change || !listed) return undefined;
    const changed = params.object ? listed.find(({ id }) => id === params.object) : listed[0];
    if (!changed) return { missing: `No changes, ${rev(compared.change.against)} → ${rev(compared.to)}` };
    return { objects: listed, chosen: changed, changed, before: changed.change === 'added' ? undefined : compared.change.against, after: changed.change === 'removed' ? undefined : compared.to };
  }
  const objects = members.filter(item => item.relation === 'manifest').map(({ id, ref }): StoredObject => ({ id, ref, hook: false }));
  const chosen = params.object ? objects.find(({ id }) => id === params.object) : objects[0];
  if (!chosen) return objects.length ? { missing: `Not in ${rev(coverage.revision)}` } : undefined;
  // The text that a person reads stays that of its revision when a newer one comes.
  const opened = Number(params.at?.slice(1));
  return { objects, chosen, after: opened > 0 ? opened : coverage.revision };
}
