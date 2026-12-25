import { Badge, DataTable, Icon, ListRows, ResourceRef, SectionCard, StackBar, Status, Text, type DataTableColumn, type ListRow, type StackBarPart } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { valueOf, type HookMember, type Member, type ReleaseAct, type ReleaseFacts } from './facts';
import { glyphOf, isPod, isWorkload, titleOf } from './objects';
import { spent } from './operations';
import { Word } from './parts';
import { OpenRun } from './release';
import { isRunning, sinceOf } from './standing';
import styles from './views.module.css';
import { age, clock, face, hookFace, QUIET_MS, rev, statusProps, workOf } from './words';

// What moves in a release while an operation runs or its Pods are replaced, whoever began it. All of it is in the facts of the page: nothing is asked for it.

type Set = { readonly ready: number; readonly desired: number; readonly pods: readonly Member[] };
type Moving = { readonly workload: Member; readonly current?: Set | undefined; readonly previous?: Set | undefined; readonly pods: readonly Member[]; readonly ready: number; readonly desired: number };

const roleOf = (member: Member) => valueOf(member.live)?.state.role;
function movingIn(members: readonly Member[]): readonly Moving[] {
  const under = new Map<string, Member[]>();
  for (const member of members) if (member.relation === 'controller') { const list = under.get(member.owner); if (list) list.push(member); else under.set(member.owner, [member]); }
  const podsOf = (id: string) => under.get(id)?.filter(item => isPod(item.ref)) ?? [];
  return members.flatMap((workload): Moving[] => {
    const replicas = valueOf(workload.live)?.replicas;
    if (workload.relation !== 'manifest' || !isWorkload(workload.ref) || !replicas) return [];
    const sets = under.get(workload.id)?.filter(item => item.ref.kind === 'ReplicaSet') ?? [];
    const side = (rollout: 'current' | 'previous'): Set | undefined => {
      const own = sets.filter(item => valueOf(item.live)?.rollout === rollout), sum = (key: 'ready' | 'desired') => own.reduce((all, item) => all + (valueOf(item.live)?.replicas?.[key] ?? 0), 0);
      const set = { ready: sum('ready'), desired: sum('desired'), pods: own.flatMap(item => podsOf(item.id)) };
      return own.length && (set.desired || set.ready || set.pods.length) ? set : undefined;
    };
    return [{ workload, ...replicas, current: side('current'), previous: side('previous'), pods: [...podsOf(workload.id), ...sets.flatMap(item => podsOf(item.id))] }];
  });
}
/** Both sides of a rollout have Pods. Before the first new one and after the last old one there is nothing to tell apart. */
const isReplacing = ({ current, previous }: Moving) => current !== undefined && previous !== undefined;

/** The Pods that run and those that fail. What is left of the track is the Pods that start. */
function barOf({ current, previous, pods, ready, desired }: Moving): { readonly parts: readonly StackBarPart[]; readonly max: number } {
  const next = current ?? { ready, desired, pods }, split = current !== undefined && previous !== undefined;
  const failing = Math.min(next.pods.filter(pod => roleOf(pod) === 'error').length, Math.max(0, next.desired - next.ready));
  return { max: next.desired + (split ? previous.ready : 0), parts: [
    ...(split ? [{ label: 'Old, ready', value: previous.ready, tone: 'muted' as const }] : []),
    { label: split ? 'New, ready' : 'Ready', value: next.ready, tone: split ? 'info' : 'success' },
    { label: 'Failing', value: failing, tone: 'error' },
  ] };
}

const SHOWN = 6, SIDES = 2;
/** It draws every Pod of the release, so no other card has to. */
export function drawsPods(members: readonly Member[]): boolean {
  const drawn = movingIn(members).filter(isReplacing).slice(0, SIDES).flatMap(({ current, previous }) => [current!.pods, previous!.pods]);
  return drawn.length > 0 && drawn.every(pods => pods.length <= SHOWN) && drawn.reduce((sum, pods) => sum + pods.length, 0) === members.filter(({ ref, relation }) => relation === 'controller' && isPod(ref)).length;
}
const PodList = ({ label, set, act }: { readonly label: string; readonly set: Set; readonly act: ReleaseAct }) => <div>
  <div className={styles.side}><Text>{label}</Text><Text tone="muted">{`${set.ready} of ${set.desired} ready`}</Text></div>
  <ListRows label={`${label} Pods`} rows={[...set.pods.slice(0, SHOWN).map((pod): ListRow => {
    const state = valueOf(pod.live)?.state, to = act.link.object?.(pod);
    const row = { id: pod.id, icon: state && <Badge status={state.role} label={state.label} focusable={false} />, title: pod.ref.name, meta: state && state.role !== 'healthy' ? state.label : undefined };
    return to ? { ...row, to } : row;
  }), ...(set.pods.length > SHOWN ? [{ id: 'more', title: <Text tone="muted">{`+${set.pods.length - SHOWN} more`}</Text> } satisfies ListRow] : [])]} />
</div>;

/** From when a recovery is possible. It is said once nothing was heard for a minute: a client that is at work leaves traces. */
function recoveryAt({ pending, now }: ReleaseFacts): string | undefined {
  if (!pending?.quietAt || pending.stuck || pending.run) return undefined;
  const left = Date.parse(pending.quietAt) - Date.parse(now);
  return left > 0 && left <= QUIET_MS - 60_000 ? `Recovery from ${clock(pending.quietAt)}` : undefined;
}

/** The operation or the rollout as it stands: its hooks, each workload with its old and its new Pods, and how long it has been going on. */
export function Activity({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { members, head, now, connection } = facts, running = isRunning(facts), since = running ? sinceOf(facts) : undefined, work = workOf(head.status);
  const moving = useMemo(() => movingIn(members), [members]), replacing = moving.filter(isReplacing);
  const title = running && work ? [work.doing, work.to, rev(head.number)].filter(Boolean).join(' ') : replacing.length ? `Rolling out ${rev(head.number)}` : 'Pods starting';
  // Only what ran in this operation. A record keeps the end of a hook from the last time.
  const hooks = members.filter((item): item is HookMember => item.relation === 'hook' && item.hook.from !== undefined && (item.hook.status === 'Running' || (since !== undefined && Date.parse(item.hook.from) >= Date.parse(since))));
  const columns = useMemo((): readonly DataTableColumn<Moving>[] => [
    { id: 'name', header: 'Workload', fit: 'id', lead: 22, text: ({ workload }) => titleOf(workload.ref), cell: ({ workload }) => <ResourceRef kind={workload.ref.kind} name={workload.ref.name} target={act.link.object?.(workload)} {...glyphOf(connection, workload.ref)} /> },
    { id: 'bar', header: 'Pods', fit: 'fixed', width: 180, cell: item => <StackBar label={`Pods of ${item.workload.ref.name}`} size="micro" {...barOf(item)} /> },
    { id: 'ready', header: 'Ready', fit: 'fixed', width: 76, align: 'end', cell: ({ ready, desired }) => `${ready} of ${desired}` },
    { id: 'state', header: 'Status', fit: 'fixed', width: 150, cell: item => {
      const state = valueOf(item.workload.live)!.state, failing = (item.current?.pods ?? item.pods).find(pod => roleOf(pod) === 'error');
      return <Word face={failing ? valueOf(failing.live)!.state : isReplacing(item) && state.role !== 'error' ? { role: 'progress', label: 'Rolling out', motion: 'auto' } : { ...state, label: state.label.replace(/\s\d+\/\d+$/, '') }} />;
    } },
  ], [act, connection]);
  return <SectionCard title={title} meta={[since && age(since, now), recoveryAt(facts)].filter(Boolean).join(' · ') || undefined} actions={running && <OpenRun act={act} />}>
    {!hooks.length && !moving.length && <ListRows label={title} rows={[{ id: 'none', title: <Text tone="muted">Nothing to show yet</Text> }]} />}
    {hooks.length > 0 && <ListRows label="Hooks of this operation" rows={hooks.map(({ id, ref, hook: { status, events, from, to } }) => {
      const shown = status === 'Running' ? { ...face('progress', status), motion: 'auto' as const } : hookFace(status);
      return { id, icon: <Icon name="workflow" />, title: titleOf(ref), detail: events, meta: <Status {...statusProps(shown)}>{to || status === 'Running' ? `${status} · ${spent(from!, to ?? now)}` : status}</Status> };
    })} />}
    {moving.length > 0 && <DataTable label="Workloads" rows={moving} columns={columns} getRowKey={({ workload }) => workload.id} maxHeight={256} />}
    {replacing.slice(0, SIDES).map(({ workload, current, previous }) => <section key={workload.id} className={styles.sides} aria-label={`Pods of ${workload.ref.name}`}>
      <PodList label={replacing.length > 1 ? `Old ${workload.ref.name}` : 'Old'} set={previous!} act={act} /><PodList label={replacing.length > 1 ? `New ${workload.ref.name}` : 'New'} set={current!} act={act} />
    </section>)}
  </SectionCard>;
}
