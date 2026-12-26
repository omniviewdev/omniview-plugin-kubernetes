import { toolOf, valueOf, type ReleaseAct, type ReleaseFacts } from './facts';
import { ownObjects } from './contents';
import { isPod, isWorkload, loggedKind, templateOf } from './objects';
import { cannotUpgrade, isRunning } from './standing';
import { rev } from './words';

// What fits the cause of a failure. Each of them opens a review or a page, and changes nothing by itself.

export type Way = { readonly id: 'rollback' | 'values' | 'logs' | 'open'; readonly label: string; readonly icon: 'undo' | 'file-code' | 'scroll-text' | 'box'; readonly disabledReason?: string | undefined; readonly go: () => void };

/** The newest revision, when it brought the Pod template of the first failing Pod and no older Pod fails too. Then the cause is no older than it. */
export function newIn({ health, members, head }: Pick<ReleaseFacts, 'health' | 'members' | 'head'>): number | undefined {
  const value = valueOf(health), first = value?.cause && members.find(({ id }) => id === value.failing[0]);
  if (!first || !isPod(first.ref) || head.number < 2) return undefined;
  const byId = new Map(members.map(item => [item.id, item]));
  if (templateOf(first, byId) !== head.number) return undefined;
  const older = members.some(item => isPod(item.ref) && valueOf(item.live)?.state.role === 'error' && templateOf(item, byId) !== head.number);
  return older ? undefined : head.number;
}

export function waysOut(facts: ReleaseFacts, act: ReleaseAct): readonly Way[] {
  const { health, members, head, rollback: back, pending, manager } = facts, value = valueOf(health), first = value && members.find(({ id }) => id === value.failing[0]);
  if (!value || !first) return [];
  const { openObject, link, rollback, upgrade, logs } = act, workload = members.find(({ id, ref }) => value.failing.includes(id) && isWorkload(ref));
  const opened = value.cause === 'config' && workload ? workload : first;
  const open: Way[] = openObject && link.object?.(opened) ? [{ id: 'open', icon: 'box', label: `Open ${opened.ref.kind}`, go: () => { openObject(opened); } }] : [];
  // A tool that works on the release would take back what is changed beside it.
  const writes = !toolOf(manager), held = isRunning(facts) ? 'An operation runs' : pending ? `${rev(head.number)} has no result` : undefined;
  const goBack: Way[] = writes && rollback && back ? [{ id: 'rollback', icon: 'undo', label: `Review rollback to ${rev(back.to)}…`, disabledReason: held, go: () => { rollback(back.to); } }] : [];
  const values: Way[] = writes && upgrade ? [{ id: 'values', icon: 'file-code', label: 'Edit values…', disabledReason: cannotUpgrade(head) ?? held, go: () => { upgrade(); } }] : [];
  // Only a workload of this very release is named here, as in the header.
  const spoken = logs && workload && ownObjects(members, loggedKind).find(({ id }) => id === workload.id);
  const read: Way[] = spoken ? [{ id: 'logs', icon: 'scroll-text', label: 'Logs', go: () => { logs(spoken); } }] : [];
  switch (value.cause) {
    case 'image': { const writing = newIn(facts) ? [...goBack, ...values] : []; return writing.length ? writing : open; }
    case 'exit': return [...read, ...open];
    case 'memory': case 'place': return [...values, ...open];
    default: return open;
  }
}
