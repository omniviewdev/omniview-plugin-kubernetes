import { toolOf, valueOf, type ReleaseAct, type ReleaseFacts } from './facts';
import { ownObjects } from './contents';
import { isPod, loggedKind, openable, rootOf, templateOf } from './objects';
import { cannotUpgrade, isRunning } from './standing';
import { rev } from './words';

// What fits the cause of a failure. Each of them opens a review or a page, and changes nothing by itself.

export type Way = { readonly id: 'rollback' | 'values' | 'logs' | 'open'; readonly label: string; readonly icon: 'undo' | 'file-code' | 'scroll-text' | 'box'; readonly disabledReason?: string | undefined; readonly go: () => void };

/** A Pod that came later replaced one that nobody knows about any more. */
const WITH_IT = 10 * 60_000, CLOCKS = 60_000;
/** The newest revision, where it is proven to have brought the cause: it changed the image that the Pod cannot run, in the workload of that Pod, the Pod came with it, and none that it made was ever ready. One that was ready once says that something else is wrong now, such as a node, a registry or a database. What else a revision changed in a container is not told, so it proves nothing. */
export function newIn({ health, members, head, pods }: Pick<ReleaseFacts, 'health' | 'members' | 'head' | 'pods'>): number | undefined {
  const value = valueOf(health), first = value && members.find(({ id }) => id === value.failing[0]), all = valueOf(pods), change = valueOf(head.change), live = first && valueOf(first.live);
  if (!first || !live || !isPod(first.ref) || (value.cause !== 'image' && value.cause !== 'exit') || !change || !head.at || !live.created) return undefined;
  // One that is not listed could serve, or be older and fail too.
  if (!all || all.more || all.gap) return undefined;
  const after = Date.parse(live.created) - Date.parse(head.at);
  if (!(after >= -CLOCKS && after <= WITH_IT)) return undefined;
  const byId = new Map(members.map(item => [item.id, item])), above = rootOf(first, byId), root = above.id;
  // The cluster says that this very template was there in full: whatever is wrong came later.
  if (valueOf(above.live)?.served) return undefined;
  if (templateOf(first, byId) !== head.number) return undefined;
  const image = live.facts?.find(({ label }) => label === 'Image')?.value;
  if (!image || !change.fields.some(({ field, from, to, in: where }) => field === 'image' && where?.includes(root) && to.text === image && from.text !== image && !from.masked)) return undefined;
  const disproved = members.some(item => {
    if (!isPod(item.ref)) return false;
    const template = templateOf(item, byId), other = valueOf(item.live);
    return template === head.number ? rootOf(item, byId).id === root && other?.pod?.neverReady !== true : other?.state.role === 'error' || template === undefined;
  });
  return disproved ? undefined : head.number;
}

export function waysOut(facts: ReleaseFacts, act: ReleaseAct): readonly Way[] {
  const { health, members, head, rollback: back, pending, manager } = facts, value = valueOf(health), first = value && members.find(({ id }) => id === value.failing[0]);
  if (!value || !first) return [];
  // Everything here is about the one that the title names, and what that belongs to. Another workload can fail for a reason of its own.
  const { openObject, link, rollback, upgrade, logs } = act, workload = rootOf(first, new Map(members.map(item => [item.id, item])));
  const opened = value.cause === 'config' ? workload : first, since = newIn(facts);
  const open: Way[] = openObject && openable(link.object?.(opened)) ? [{ id: 'open', icon: 'box', label: `Open ${opened.ref.kind}`, go: () => { openObject(opened); } }] : [];
  // A tool that works on the release would take back what is changed beside it.
  const writes = !toolOf(manager), held = isRunning(facts) ? 'An operation runs' : pending ? `${rev(head.number)} has no result` : undefined;
  // Back to the revision that had another image, and to none that was not compared.
  const goBack: Way[] = back && since && writes && rollback && back.to === valueOf(head.change)?.against ? [{ id: 'rollback', icon: 'undo', label: `Review rollback to ${rev(back.to)}…`, disabledReason: held, go: () => { rollback(back.to); } }] : [];
  const values: Way[] = writes && upgrade ? [{ id: 'values', icon: 'file-code', label: 'Edit values…', disabledReason: cannotUpgrade(head) ?? held, go: () => { upgrade(); } }] : [];
  // Only a workload of this very release is named here, as in the header.
  const spoken = logs && ownObjects(members, loggedKind).find(({ id }) => id === workload.id);
  const read: Way[] = spoken ? [{ id: 'logs', icon: 'scroll-text', label: 'Logs', go: () => { logs(spoken); } }] : [];
  switch (value.cause) {
    case 'image': case 'exit': return (goBack.length ? [...goBack, ...(value.cause === 'image' ? values : read)] : [...read, ...values, ...open]).slice(0, 2);
    case 'memory': case 'place': return [...values, ...open];
    default: return open;
  }
}
