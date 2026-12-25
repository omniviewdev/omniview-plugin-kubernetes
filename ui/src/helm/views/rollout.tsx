import { Button, DataTable, Disclosure, Icon, LogView, MiddleEllipsis, ResourceGlyph, StackBar, Status, Text, tip, type DataTableColumn, type EventListEntry, type LogFeed } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import { homeOf, idOf, type Connection, type ReleaseName } from './facts';
import { glyphOf, titleOf } from './objects';
import { brief, type LiveRun, type Rollout, type RolloutItem, type RolloutPod, type RolloutSide } from './operations';
import styles from './views.module.css';
import { age, clock, face, statusProps, type Face } from './words';

// The Pods of each workload that a run rolls out, the new ones beside the old ones, and what one of them says of itself.
// Which side a Pod is on comes with it, from the UID of what owns it or the revision that its owner gave it. Nothing here reads it out of a name.

/** What is asked of the open Pod. It is read while the Pod is open, and kept nowhere. */
export type PodQuestion = {
  readonly namespace: string; readonly pod: RolloutPod;
  /** The log of the container before its restart. */
  readonly previous: boolean;
  /** The run is over: it is read and not followed. */
  readonly once: boolean;
};
export type PodEvidence = {
  readonly state: 'reading' | 'there' | 'gone' | 'denied' | 'failed';
  readonly container?: string | undefined; readonly log?: LogFeed | undefined; readonly events: readonly EventListEntry[];
  /** The events may not be read. */
  readonly denied?: 'events' | undefined;
  readonly openLog?: { readonly onSelect: () => void; readonly disabledReason?: string | undefined } | undefined;
};
export type RolloutAct = {
  /** Opens the page of an object, where the plugin has one. */
  readonly openObject: (object: string) => (() => void) | undefined;
  readonly evidence: (question: PodQuestion, draw: (evidence: PodEvidence) => ReactNode) => ReactNode;
};

/** The last end says more than the pause after it: `OOMKilled`, not `CrashLoopBackOff`. */
const reasonOf = ({ reason, ended }: RolloutPod) => ended && ended !== 'Error' ? ended : reason ?? ended ?? 'Failed';
function podFace(pod: RolloutPod): Face {
  switch (pod.word) {
    case 'ready': return face('healthy', 'Ready');
    case 'starting': return face('progress', 'Starting');
    case 'stopping': return face('progress', 'Stopping');
    case 'notReady': return face('attention', 'Not ready');
    case 'failing': return face('error', reasonOf(pod));
    case 'ended': return face('stopped', 'Ended');
    case 'unknown': return face('stopped', 'Unknown');
  }
}
/** The Pod that a person looks for: one that fails, else one that runs and does not get ready. */
const worstIn = ({ current, previous }: RolloutItem) => { const all = [...current.items, ...previous?.items ?? []]; return all.find(({ word }) => word === 'failing') ?? all.find(({ word }) => word === 'notReady'); };
const failingIn = ({ current, previous }: RolloutItem) => current.failing + (previous?.failing ?? 0);
export const isFailing = (rollout: Rollout | undefined) => rollout?.items.some(item => failingIn(item) > 0) === true;

/** Each workload that is not ready, those that fail first: `Deployment web 140/200, 8 failing`. */
export const notReadyIn = (rollout: Rollout | undefined): readonly string[] => (rollout?.items ?? []).filter(({ hook, current }) => !hook && current.ready < current.desired).sort((a, b) => Number(failingIn(b) > 0) - Number(failingIn(a) > 0))
  .map(({ ref, current: { ready, desired, failing } }) => `${titleOf(ref)} ${ready}/${desired}${failing ? `, ${failing} failing` : ''}`);

/** `Failed 1/3`, of a Job that a run waits for and that has a try left. */
export const triesIn = (rollout: Rollout | undefined, object: string | undefined) => { const tries = rollout?.items.find(({ id, hook }) => hook && id === object)?.attempts; return tries?.failed ? `Failed ${tries.failed}/${tries.limit}` : undefined; };
function itemFace(item: RolloutItem, run: LiveRun, over: boolean): Face {
  const { id, hook, current } = item;
  if (hook) {
    const step = run.steps.find(({ kind, object }) => kind === 'hook' && object === id);
    // A Job that has a try left still runs, whatever became of the one before.
    const tries = triesIn(run.rollout, id);
    if (step?.state === 'active') return tries ? face('attention', tries) : { role: 'progress', label: 'Running', motion: 'auto' };
    return step?.state === 'passed' ? face('healthy', 'Succeeded') : step?.state === 'failed' ? face('error', 'Failed') : face('stopped', 'Unknown');
  }
  return face(current.failing ? 'error' : current.ready >= current.desired ? 'healthy' : over ? 'attention' : 'progress', `${current.ready}/${current.desired}`);
}

type Row = { readonly id: string; readonly pod: RolloutPod; readonly inside: boolean; readonly group?: undefined } | { readonly id: string; readonly group: { readonly reason: string; readonly count: number; readonly open: boolean }; readonly pod?: undefined; readonly inside?: undefined };
const SHOWN = 8, BESIDE = 4;
/** Pods that fail for one cause are one line, which opens. `left` counts those that no line stands for. */
function rowsOf({ causes, items, total }: RolloutSide, open: ReadonlySet<string>, most: number): { readonly rows: readonly Row[]; readonly left: number } {
  const groups = causes.filter(({ count }) => count > 1), grouped = new Set(groups.map(({ reason }) => reason));
  const isGrouped = (pod: RolloutPod) => pod.word === 'failing' && grouped.has(reasonOf(pod)), single = items.filter(pod => !isGrouped(pod)), shown = single.slice(0, most);
  return {
    rows: [...groups.flatMap((group): Row[] => {
      const { reason } = group, id = `cause:${reason}`, isOpen = open.has(id);
      return [{ id, group: { ...group, open: isOpen } }, ...(isOpen ? items.filter(pod => isGrouped(pod) && reasonOf(pod) === reason).map((pod): Row => ({ id: pod.uid, pod, inside: true })) : [])];
    }), ...shown.map((pod): Row => ({ id: pod.uid, pod, inside: false }))],
    left: Math.max(0, total - shown.length - groups.reduce((sum, { count }) => sum + count, 0)),
  };
}

const columns = (now: string, sided: boolean, nodes: boolean): readonly DataTableColumn<Row>[] => [
  { id: 'name', header: 'Pod', fit: 'flex', text: ({ pod, group }) => pod?.name ?? `${group!.count} Pods`, cell: ({ pod, inside, group }) => pod ? <span className={styles.object} data-inside={inside || undefined}><MiddleEllipsis>{pod.name}</MiddleEllipsis></span>
    : <span className={styles.object}><Icon name={group.open ? 'chevron-down' : 'chevron-right'} />{`${group.count} Pods`}</span> },
  { id: 'state', header: 'State', fit: 'fixed', width: 148, cell: ({ pod, group }) => { const shown = pod ? podFace(pod) : face('error', group.reason); return <Status {...statusProps(shown)}>{shown.label}</Status>; } },
  { id: 'restarts', header: 'Restarts', fit: 'fixed', width: 68, align: 'end', cell: ({ pod }) => pod && String(pod.restarts) },
  { id: 'age', header: 'Age', fit: 'fixed', width: 60, align: 'end', cell: ({ pod }) => pod && (pod.created ? age(pod.created, now) : '—') },
  ...(nodes ? [{ id: 'node', header: 'Node', fit: sided ? 'fixed' : 'flex', width: 88, text: ({ pod }) => pod?.node ?? '', cell: ({ pod }) => pod && (pod.node ? <MiddleEllipsis>{pod.node}</MiddleEllipsis> : '—') } satisfies DataTableColumn<Row>] : []),
];

type SideProps = {
  readonly label: string; readonly side: RolloutSide; readonly now: string; readonly sided: boolean; readonly nodes: boolean;
  /** One of its Pods is open under it, and has to stay in sight. */
  readonly beside: boolean;
  readonly onOpen: (uid: string) => void; readonly openAll: (() => void) | undefined;
};
function Side({ label, side, now, sided, nodes, beside, onOpen, openAll }: SideProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set()), [all, showAll] = useState(false);
  const { rows, left } = rowsOf(side, open, all ? Infinity : beside ? BESIDE : SHOWN), rest = `${left} more`;
  const activate = ({ id, group }: Row) => { if (group) setOpen(last => { const next = new Set(last); if (!next.delete(id)) next.add(id); return next; }); else onOpen(id); };
  const more = !all && rowsOf(side, open, Infinity).left < left ? () => { showAll(true); } : openAll;
  return <section className={styles.rolled} aria-label={sided ? `${label} Pods` : 'Pods'}>
    {sided && <div className={styles.side}><Text>{label}</Text><span className={styles.facts}>{side.failing > 0 && <Status role="error">{`${side.failing} failing`}</Status>}<Text tone="muted">{`${side.ready}/${side.desired} ready`}</Text></span></div>}
    {rows.length > 0 && <DataTable label={sided ? `${label} Pods of the workload` : 'Pods of the workload'} rows={rows} columns={columns(now, sided, nodes)} getRowKey={({ id }) => id} onRowActivate={activate} />}
    {left > 0 && <div className={styles.inset}>{more ? <Button size="row" variant="ghost" onClick={more}>{rest}</Button> : <Text tone="muted">{rest}</Text>}</div>}
  </section>;
}

function Said({ question: { pod, namespace, previous }, evidence, openObject }: { readonly question: PodQuestion; readonly evidence: PodEvidence; readonly openObject: RolloutAct['openObject'] }) {
  const { state, log, events, denied, openLog, container = pod.container } = evidence, gone = state === 'gone';
  const openPod = openObject(idOf({ group: '', kind: 'Pod', namespace, name: pod.name })), warned = events.length > 0 || denied === 'events';
  const shown = gone ? face('stopped', 'Gone') : pod.word === 'notReady' && events.some(({ reason }) => reason === 'Unhealthy') ? face('error', 'Probe failed') : podFace(pod);
  return <section className={styles.cause} aria-label={`Pod ${pod.name}`}>
    <div className={styles.row}>
      <div className={styles.facts}><Status {...statusProps(shown)}>{shown.label}</Status><Text>{pod.name}</Text>{container && <Text tone="muted">{`${container}${log && previous ? ', previous' : ''}`}</Text>}
        {pod.exitCode !== undefined && <Text tone="muted">{`Exit ${pod.exitCode}`}</Text>}{pod.why && <Text>{brief(pod.why)}</Text>}{pod.node && <Text tone="muted">{pod.node}</Text>}{state === 'reading' && <Status role="progress">Reading</Status>}{state === 'denied' && <Text tone="muted">Log: no access</Text>}{state === 'failed' && <Text tone="muted">Log not read</Text>}</div>
      <div className={styles.actions}>
        <Button size="compact" icon="scroll-text" disabledReason={gone ? 'Gone' : openLog ? openLog.disabledReason : 'Not read'} onClick={() => { openLog?.onSelect(); }}>Open log</Button>
        <Button size="compact" disabledReason={gone ? 'Gone' : openPod ? undefined : 'No page'} onClick={() => { openPod?.(); }}>Open Pod</Button>
      </div>
    </div>
    {(log || warned) && <div className={styles.said} data-halves={Number(!!log) + Number(warned)}>
      {log && <div className={styles.lines}><LogView label={`${pod.name} · ${container ?? ''}`} feed={log} excerpt={12} timestamps="utc" wrap /></div>}
      {warned && <ul className={styles.warned} aria-label={`Warnings of ${pod.name}`}>{denied === 'events' && <li><Text tone="muted">Events: no access</Text></li>}
        {events.map(({ id, at, reason, message, count = 1 }) => <li key={id}><div className={styles.facts}><Status role="attention">{reason}</Status><Text tone="muted">{clock(new Date(at).toISOString(), true)}</Text>{count > 1 && <Text tone="muted">{`×${count}`}</Text>}</div><div className={styles.told} {...tip(message)}>{message}</div></li>)}</ul>}
    </div>}
  </section>;
}

type Props = { readonly run: LiveRun; readonly rollout: Rollout; readonly release: ReleaseName; readonly connection: Connection; readonly now: string; readonly act: RolloutAct };
/** Every workload that the run waits for, and every hook that made Pods. The first that fails is open, with its Pod. */
export function RolloutView({ run, rollout: { at, items, needs, partial, more }, release, connection, now: moment, act }: Props) {
  const over = run.ended !== undefined, now = over ? at : moment;
  const ordered = [...items].sort((a, b) => Number(failingIn(b) > 0) - Number(failingIn(a) > 0));
  // Where nothing fails, what still moves is what a person looks for.
  const first = ordered.find(worstIn) ?? ordered.find(({ current }) => current.ready < current.desired);
  const [chosen, choose] = useState<Readonly<Record<string, boolean>>>({}), [pods, setPods] = useState<Readonly<Record<string, string | undefined>>>({});
  return <div className={styles.rollout} role="group" aria-label="Rollout">
    {(over || partial) && <div className={styles.side}><span className={styles.facts}>{over && <Status role="stopped">{`As of ${clock(at, true)}`}</Status>}{needs ? <Status role="attention">{`Needs ${needs}`}</Status> : partial && <Status role="attention">Not all read</Status>}</span></div>}
    {ordered.map(item => {
      const { id, ref, hook, sided, current, previous } = item, open = chosen[id] ?? item === first, all = [...current.items, ...previous?.items ?? []], nodes = new Set(all.flatMap(({ node }) => node ?? [])).size > 1;
      const pod = id in pods ? all.find(({ uid }) => uid === pods[id]) : item === first ? worstIn(item) : undefined, shown = itemFace(item, run, over);
      const side = { now, sided, nodes, beside: pod !== undefined, openAll: act.openObject(id), onOpen: (uid: string) => { setPods(last => ({ ...last, [id]: pod?.uid === uid ? undefined : uid })); } };
      const question = pod && { namespace: ref.namespace ?? homeOf(release), pod, previous: pod.restarts > 0 && (pod.word === 'failing' || pod.word === 'notReady'), once: over };
      return <Disclosure key={id} title={titleOf(ref)} meta={hook} open={open} onOpenChange={next => { choose(last => ({ ...last, [id]: next })); }} lead={<ResourceGlyph {...glyphOf(connection, ref)} decorative />}
        aside={<span className={styles.facts}>{!hook && <span className={styles.bar}><StackBar label={`Pods of ${ref.name}`} size="micro" max={current.desired} parts={[{ label: 'Ready', value: current.ready, tone: 'success' }, { label: 'Failing', value: Math.min(current.failing, Math.max(0, current.desired - current.ready)), tone: 'error' }]} /></span>}<Status {...statusProps(shown)}>{shown.label}</Status></span>}>
        <div className={previous ? styles.sides : undefined}><Side label="New" side={current} {...side} />{previous && <Side label="Old" side={previous} {...side} />}</div>
        {question && act.evidence(question, evidence => <Said question={question} evidence={evidence} openObject={act.openObject} />)}
      </Disclosure>;
    })}
    {more > 0 && <div className={styles.inset}><Text tone="muted">{`${more} more`}</Text></div>}
  </div>;
}
