import { Button, DataTable, Disclosure, Icon, LogView, ResourceGlyph, StackBar, Status, Text, tip, type DataTableColumn, type EventListEntry, type LogFeed } from '@omniviewdev/kit';
import { useEffect, useState, type ReactNode } from 'react';

import { homeOf, idOf, type Connection, type ObjectRef, type ReleaseName } from './facts';
import { glyphOf, titleOf } from './objects';
import { brief, type LiveRun, type Rollout, type RolloutItem, type RolloutPod, type RolloutSide } from './operations';
import { Clock } from './parts';
import { Named, nodeRef, Ref, type LinkOf } from './refs';
import styles from './views.module.css';
import { age, clock, face, statusProps, utc, type Face } from './words';

// The Pods of each workload that a run rolls out, the new ones beside the old ones, and what one of them says of itself.
// Which side a Pod is on comes with it, from the UID of what owns it or the revision that its owner gave it. Nothing here reads it out of a name.

/** What is asked of the open Pod. It is read while the Pod is open, and kept nowhere. */
export type PodQuestion = {
  readonly run: string;
  /** The workload that it is of. */
  readonly object: string;
  /** The list of the Pods is whole, and it is not in there any more. */
  readonly went?: boolean | undefined;
  readonly namespace: string; readonly pod: RolloutPod;
  /** The log of the container before its restart. */
  readonly previous: boolean;
  /** The run is over: it is read and not followed. */
  readonly once: boolean;
  /** It is not open. Only its warnings are asked for. */
  readonly quiet?: boolean | undefined;
};
export type PodEvidence = {
  readonly state: 'reading' | 'there' | 'gone' | 'denied' | 'failed';
  readonly container?: string | undefined; readonly log?: LogFeed | undefined; readonly events: readonly EventListEntry[];
  /** How the reading of the log went. Absent: the container never ran. */
  readonly logState?: 'opening' | 'lines' | 'empty' | 'denied' | 'failed' | undefined;
  /** Of a Pod that is gone: its last lines, read at that time. Without a feed it wrote none. `pod`: the one that wrote them, which failed as this one did. */
  readonly kept?: { readonly feed?: LogFeed | undefined; readonly at: string; readonly pod: string; readonly container: string } | undefined;
  /** Since when the container runs. */
  readonly runs?: string | undefined;
  /** The events may not be read. */
  readonly denied?: 'events' | undefined;
  readonly openLog?: { readonly onSelect: () => void; readonly disabledReason?: string | undefined } | undefined;
};
export type RolloutAct = {
  readonly linkOf?: LinkOf | undefined;
  /** Opens the page of an object, where the plugin has one. */
  readonly openObject: (object: string) => (() => void) | undefined;
  readonly evidence: (question: PodQuestion, draw: (evidence: PodEvidence) => ReactNode) => ReactNode;
};

/** The word under which its side counts it. */
const reasonOf = ({ reason, ended }: RolloutPod) => reason ?? ended ?? 'Failed';
const isBad = ({ word, unstable }: RolloutPod) => word === 'failing' || unstable === true;
function podFace(pod: RolloutPod): Face {
  // It stays among the failing ones, and does not claim a pause that is over.
  if (pod.unstable && pod.word !== 'failing') return face('error', 'Crashed, running');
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
const podsOf = ({ current, previous }: RolloutItem) => [...current.items, ...previous?.items ?? []];
/** The Pod that says why. One that is not ready yet says nothing: nearly each Pod is that at first. It is the reason once it is `stuck`, or once the run ended because its workload did not get ready. */
const worstIn = (item: RolloutItem, { outcome }: LiveRun, stuck: readonly string[] = []) => podsOf(item).find(isBad) ?? podsOf(item).find(({ word, uid }) => word === 'notReady' && (stuck.includes(uid) || outcome?.notReady.includes(item.id)));
const failingIn = ({ current, previous }: RolloutItem) => current.failing + (previous?.failing ?? 0);
/** The Pods say why the run fails, or failed. */
export const explains = (run: LiveRun) => run.rollout?.items.some(item => failingIn(item) > 0 || worstIn(item, run)) === true;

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
    return step?.state === 'passed' ? face('healthy', 'Succeeded') : step?.result === 'stopped' ? face('stopped', 'Not followed') : step?.state === 'failed' ? face('error', 'Failed') : face('stopped', 'Unknown');
  }
  return face(current.failing ? 'error' : current.ready >= current.desired ? 'healthy' : over ? 'attention' : 'progress', `${current.ready}/${current.desired}`);
}

type Row = { readonly id: string; readonly pod: RolloutPod; readonly inside: boolean; readonly group?: undefined } | { readonly id: string; readonly group: { readonly reason: string; readonly count: number; readonly open: boolean }; readonly pod?: undefined; readonly inside?: undefined };
const SHOWN = 8, BESIDE = 4;
/** The same things in the order in which they were seen first, for as long as `keeps`: what is new comes in below. */
function useKept(ids: readonly string[], keeps: boolean): readonly string[] {
  const [held, hold] = useState(ids), next = keeps ? [...held.filter(id => ids.includes(id)), ...ids.filter(id => !held.includes(id))] : ids;
  if (next.length !== held.length || next.some((id, place) => id !== held[place])) hold(next);
  return next;
}
/** Pods that fail for one cause are one line, which opens, where they would not all be seen beside the open one. `left` counts those that no line stands for. */
function rowsOf({ causes, items, total }: RolloutSide, open: ReadonlySet<string>, most: number): { readonly rows: readonly Row[]; readonly left: number } {
  const groups = total > BESIDE ? causes.filter(({ count }) => count > 1) : [], grouped = new Set(groups.map(({ reason }) => reason));
  const isGrouped = (pod: RolloutPod) => isBad(pod) && grouped.has(reasonOf(pod)), single = items.filter(pod => !isGrouped(pod)), shown = single.slice(0, most);
  return {
    rows: [...groups.flatMap((group): Row[] => {
      const { reason } = group, id = `cause:${reason}`, isOpen = open.has(id);
      return [{ id, group: { ...group, open: isOpen } }, ...(isOpen ? items.filter(pod => isGrouped(pod) && reasonOf(pod) === reason).map((pod): Row => ({ id: pod.uid, pod, inside: true })) : [])];
    }), ...shown.map((pod): Row => ({ id: pod.uid, pod, inside: false }))],
    left: Math.max(0, total - shown.length - groups.reduce((sum, { count }) => sum + count, 0)),
  };
}

const podRef = (name: string): ObjectRef => ({ group: '', kind: 'Pod', name });
const columns = (connection: Connection, now: string, sided: boolean, nodes: boolean): readonly DataTableColumn<Row>[] => [
  { id: 'name', header: 'Pod', fit: 'flex', text: ({ pod, group }) => pod?.name ?? `${group!.count} Pods`, cell: ({ pod, inside, group }) => pod ? <span className={styles.object} data-inside={inside || undefined}><Named connection={connection} of={podRef(pod.name)} /></span>
    : <span className={styles.object}><Icon name={group.open ? 'chevron-down' : 'chevron-right'} />{`${group.count} Pods`}</span> },
  { id: 'state', header: 'State', fit: 'fixed', width: 148, cell: ({ pod, group }) => { const shown = pod ? podFace(pod) : face('error', group.reason); return <Status {...statusProps(shown)}>{shown.label}</Status>; } },
  { id: 'restarts', header: 'Restarts', fit: 'fixed', width: 68, align: 'end', cell: ({ pod }) => pod && String(pod.restarts) },
  { id: 'age', header: 'Age', fit: 'fixed', width: 60, align: 'end', cell: ({ pod }) => pod && (pod.created ? age(pod.created, now) : '—') },
  ...(nodes ? [{ id: 'node', header: 'Node', fit: sided ? 'fixed' : 'flex', width: 108, text: ({ pod }) => pod?.node ?? '', cell: ({ pod }) => pod && (pod.node ? <Named connection={connection} of={nodeRef(pod.node)} /> : '—') } satisfies DataTableColumn<Row>] : []),
];

type SideProps = {
  readonly connection: Connection;
  readonly label: string; readonly side: RolloutSide; readonly now: string; readonly sided: boolean; readonly nodes: boolean;
  /** One of its Pods is open under it, and has to stay in sight. */
  readonly beside: boolean;
  readonly onOpen: (uid: string) => void; readonly openAll: (() => void) | undefined;
};
function Side({ connection, label, side: given, now, sided, nodes, beside, onOpen, openAll }: SideProps) {
  // The bad ones come first in an answer. Under an open Pod no row moves for it.
  const uids = useKept(given.items.map(({ uid }) => uid), beside), reasons = useKept(given.causes.map(({ reason }) => reason), beside);
  const side = { ...given, items: uids.map(uid => given.items.find(pod => pod.uid === uid)!), causes: reasons.map(reason => given.causes.find(cause => cause.reason === reason)!) };
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set()), [all, showAll] = useState(false);
  const { rows, left } = rowsOf(side, open, all ? Infinity : beside ? BESIDE : SHOWN), rest = `${left} more`;
  const activate = ({ id, group }: Row) => { if (group) setOpen(last => { const next = new Set(last); if (!next.delete(id)) next.add(id); return next; }); else onOpen(id); };
  const more = !all && rowsOf(side, open, Infinity).left < left ? () => { showAll(true); } : openAll;
  return <section className={styles.rolled} aria-label={sided ? `${label} Pods` : 'Pods'}>
    {sided && <div className={styles.side}><Text>{label}</Text><span className={styles.facts}>{side.failing > 0 && <Status role="error">{`${side.failing} failing`}</Status>}<Text tone="muted">{`${side.ready}/${side.desired} ready`}</Text></span></div>}
    {rows.length > 0 && <DataTable label={sided ? `${label} Pods of the workload` : 'Pods of the workload'} rows={rows} columns={columns(connection, now, sided, nodes)} getRowKey={({ id }) => id} onRowActivate={activate} />}
    {left > 0 && <div className={styles.inset}>{more ? <Button size="row" variant="ghost" onClick={more}>{rest}</Button> : <Text tone="muted">{rest}</Text>}</div>}
  </section>;
}

const logWords: Partial<Record<NonNullable<PodEvidence['logState']>, string>> = { denied: 'Log: no access', failed: 'Log: not available', empty: 'No output' };
function Said({ connection, linkOf, question: { pod, namespace, previous, went }, evidence, openObject }: { readonly connection: Connection; readonly linkOf: LinkOf | undefined; readonly question: PodQuestion; readonly evidence: PodEvidence; readonly openObject: RolloutAct['openObject'] }) {
  const { state, logState, events, denied, openLog } = evidence, gone = went || state === 'gone', kept = gone ? evidence.kept : undefined;
  const log = kept ? kept.feed : evidence.log, container = kept?.container ?? evidence.container ?? pod.container;
  const silence = kept ? kept.feed ? undefined : logWords.empty : gone ? undefined : state === 'denied' ? logWords.denied : state === 'failed' ? logWords.failed : logState && logWords[logState];
  const openPod = openObject(idOf({ group: '', kind: 'Pod', namespace, name: pod.name })), warned = events.length > 0 || denied === 'events';
  const shown = kept ? face('stopped', `Log at ${clock(kept.at, true)}`) : gone ? face('stopped', 'Gone') : pod.word === 'notReady' && events.some(({ reason }) => reason === 'Unhealthy') ? face('error', 'Probe failed') : podFace(pod);
  return <section className={styles.cause} aria-label={`Pod ${pod.name}`}>
    <div className={styles.row}>
      <div className={styles.facts}><span {...tip(kept && utc(kept.at))}><Status {...statusProps(shown)}>{shown.label}</Status></span><Ref connection={connection} of={podRef(pod.name)} />{container && <Text tone="muted">{`${container}${log && !kept && previous ? ', previous' : ''}`}</Text>}{kept && kept.pod !== pod.name && <Text tone="muted">{`Log of ${kept.pod}`}</Text>}
        {pod.exitCode !== undefined && <Text tone="muted">{`Exit ${pod.exitCode}`}</Text>}{pod.why && <Text>{brief(pod.why)}</Text>}{pod.node && <Ref connection={connection} of={nodeRef(pod.node)} to={linkOf?.(idOf(nodeRef(pod.node)))} />}{!gone && (state === 'reading' || (logState === 'opening' && !log)) && <Status role="progress">Reading</Status>}{silence !== undefined && <Text tone="muted">{silence}</Text>}</div>
      <div className={styles.actions}>
        <Button size="compact" icon="scroll-text" disabledReason={gone ? 'Gone' : openLog ? openLog.disabledReason : 'Not read'} onClick={() => { openLog?.onSelect(); }}>Open log</Button>
        <Button size="compact" disabledReason={gone ? 'Gone' : openPod ? undefined : 'No page'} onClick={() => { openPod?.(); }}>Open Pod</Button>
      </div>
    </div>
    {(log || warned) && <div className={styles.said} data-halves={Number(!!log) + Number(warned)}>
      {log && <div className={styles.podLog}><LogView label={`${pod.name} · ${container ?? ''}`} feed={log} excerpt={12} timestamps="local" wrap /></div>}
      {warned && <ul className={styles.warned} aria-label={`Warnings of ${pod.name}`}>{denied === 'events' && <li><Text tone="muted">Events: no access</Text></li>}
        {events.map(({ id, at, reason, message, count = 1 }) => <li key={id}><div className={styles.facts}><Status role="attention">{reason}</Status><Text tone="muted"><Clock at={new Date(at).toISOString()} /></Text>{count > 1 && <Text tone="muted">{`×${count}`}</Text>}</div><div className={styles.warningText} {...tip(message)}>{message}</div></li>)}</ul>}
    </div>}
  </section>;
}

/** How many Pods that are not ready are asked for their warnings, each of another workload, and how long one may run without being ready. */
const WATCHED = 4, SLOW = 10_000;
/** Tells when a Pod does not only start slowly: its probe was refused, or it was warned about and ran for a while. */
function Unready({ evidence: { events, runs }, now, onStuck }: { readonly evidence: PodEvidence; readonly now: string; readonly onStuck: () => void }) {
  // The compiler passed this over while the hook-dependency suppression below was one it reads; it still must.
  'use no memo';
  const stuck = events.some(({ reason }) => reason === 'Unhealthy') || (events.length > 0 && runs !== undefined && Date.parse(now) - Date.parse(runs) >= SLOW);
  // Once: what it found stays.
  // oxlint-disable-next-line react/exhaustive-deps
  useEffect(() => { if (stuck) onStuck(); }, [stuck]);
  return null;
}

type Props = { readonly run: LiveRun; readonly rollout: Rollout; readonly release: ReleaseName; readonly connection: Connection; readonly now: string; readonly act: RolloutAct };
/** The open Pod of a workload, as it was seen last. `byHand`: a person opened it. */
type Open = { readonly pod: RolloutPod; readonly previous: boolean; readonly byHand: boolean; /** It failed, now or before. */ readonly failed: boolean; /** The list is whole and does not have it. */ readonly went: boolean };
/** The log before the restart is what says why. Once it is shown it stays: a container that runs again for a moment has not said it yet. */
const wantsPrevious = (pod: RolloutPod) => pod.restarts > 0 && (isBad(pod) || pod.word === 'notReady');
const openOf = (pod: RolloutPod, byHand: boolean): Open => ({ pod, previous: wantsPrevious(pod), byHand, failed: isBad(pod), went: false });
/** The same Pod in a new answer. Nothing: it went, and nobody chose it. A Pod that is not listed is gone only where the list has all of them. */
function openNow(open: Open, item: RolloutItem | undefined): Open | undefined {
  const sides = item ? [item.current, ...item.previous ? [item.previous] : []] : [], pod = sides.flatMap(({ items }) => items).find(({ uid }) => uid === open.pod.uid);
  if (pod) return pod === open.pod && !open.went ? open : { ...open, pod, previous: open.previous || wantsPrevious(pod), failed: open.failed || isBad(pod), went: false };
  if (sides.some(({ items, total }) => total > items.length) || open.went) return open;
  return open.byHand ? { ...open, went: true } : undefined;
}
/** Every workload that the run waits for, and every hook that made Pods. Nothing opens by itself before a Pod fails or its probe does. The first that does opens, with its workload, and stays: a person reads it. Only one that was not ready makes room for the first that fails. One that fails later only says so in its row. */
export function RolloutView({ run, rollout: { items, needs, partial, more }, release, connection, now: moment, act }: Props) {
  const over = run.ended !== undefined, now = run.ended ?? moment;
  const [chosen, choose] = useState<Readonly<Record<string, boolean>>>({}), [unfolded, unfold] = useState<readonly string[]>([]);
  // By workload. `null`: a person closed the Pod, so none opens by itself any more.
  const [held, hold] = useState<Readonly<Record<string, Open | null>>>({});
  const [stuck, setStuck] = useState<readonly string[]>([]);
  const pods: Record<string, Open | null> = {};
  for (const [id, open] of Object.entries(held)) { const next = open && openNow(open, items.find(item => item.id === id)); if (next !== undefined) pods[id] = next; }
  const chosenOnes = Object.entries(pods), [only] = chosenOnes;
  if (only?.[1] && chosenOnes.length === 1 && !only[1].byHand && !only[1].failed && items.some(item => podsOf(item).some(isBad))) delete pods[only[0]];
  const bad = [...items].sort((a, b) => Number(failingIn(b) > 0) - Number(failingIn(a) > 0)), free = Object.keys(pods).length === 0;
  const worst = free ? bad.find(item => podsOf(item).some(isBad)) ?? bad.find(item => worstIn(item, run, stuck)) : undefined;
  if (worst) pods[worst.id] = openOf(worstIn(worst, run, stuck)!, false);
  const unready = !free || worst || over ? [] : items.flatMap(({ id, ref, current }) => { const pod = current.items.find(({ word }) => word === 'notReady'); return pod ? [{ run: run.id, object: id, namespace: ref.namespace ?? homeOf(release), pod, previous: false, once: false, quiet: true }] : []; }).slice(0, WATCHED);
  if (Object.keys(pods).length !== Object.keys(held).length || Object.entries(pods).some(([id, open]) => open !== held[id])) hold(pods);
  if (worst && !unfolded.includes(worst.id)) unfold([...unfolded, worst.id]);
  const ordered = useKept(bad.map(({ id }) => id), true).map(id => items.find(item => item.id === id)!);
  return <div className={styles.rollout} role="group" aria-label="Rollout">
    <div className={styles.side}><span className={styles.facts}>{!over ? <Status role="progress">Live</Status> : <span {...tip(utc(now))}><Status role="stopped">{`Ended ${clock(now, true)}`}</Status></span>}{needs ? <Status role="attention">{`Needs ${needs}`}</Status> : partial && <Status role="attention">Not all read</Status>}</span></div>
    {ordered.map(item => {
      const { id, ref, hook, sided, current, previous } = item, open = chosen[id] ?? unfolded.includes(id), all = [...current.items, ...previous?.items ?? []], nodes = new Set(all.flatMap(({ node }) => node ?? [])).size > 1;
      const own = pods[id] ?? undefined, shown = itemFace(item, run, over);
      const side = { connection, now, sided, nodes, beside: own !== undefined, openAll: act.openObject(id), onOpen: (uid: string) => { const pod = all.find(one => one.uid === uid); hold({ ...pods, [id]: pod && own?.pod.uid !== uid ? openOf(pod, true) : null }); } };
      const question = own && { run: run.id, object: id, went: own.went, namespace: ref.namespace ?? homeOf(release), pod: own.pod, previous: own.previous, once: over };
      return <Disclosure key={id} title={titleOf(ref)} meta={hook} open={open} onOpenChange={next => { choose(last => ({ ...last, [id]: next })); }} lead={<ResourceGlyph {...glyphOf(connection, ref)} decorative />}
        aside={<span className={styles.facts}>{!hook && <span className={styles.bar}><StackBar label={`Pods of ${ref.name}`} size="micro" max={current.desired} parts={[{ label: 'Ready', value: current.ready, tone: 'success' }, { label: 'Failing', value: Math.min(current.failing, Math.max(0, current.desired - current.ready)), tone: 'error' }]} /></span>}<Status {...statusProps(shown)}>{shown.label}</Status></span>}>
        <div className={previous ? styles.sides : undefined}><Side label="New" side={current} {...side} />{previous && <Side label="Old" side={previous} {...side} />}</div>
        {question && act.evidence(question, evidence => <Said connection={connection} linkOf={act.linkOf} question={question} evidence={evidence} openObject={act.openObject} />)}
      </Disclosure>;
    })}
    {unready.map(question => act.evidence(question, evidence => <Unready evidence={evidence} now={now} onStuck={() => { setStuck(last => [...last, question.pod.uid]); }} />))}
    {more > 0 && <div className={styles.inset}><Text tone="muted">{`${more} more`}</Text></div>}
  </div>;
}
