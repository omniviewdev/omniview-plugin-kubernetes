import { Badge, Button, ConfirmDialog, EmptyState, ListRows, LoadingBody, Notice, ProgressBar, SectionCard, Status, Text, tip, ViewFrame, type PageHeaderCommand, type PageHeaderState } from '@omniviewdev/kit';
import type { StopRunResultV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { useBegun } from '../press';
import { valueOf, type ChangeFacts } from './facts';
import { isWorkload } from './objects';
import { appliedIn, brief, didNothing, focusOf, hasChanged, isActive, isOver, nameOfStep, nounOf, pastCause, pastFace, refIn, restOf, revStep, runFace, some, spent, stepFace, storedOf, titleIn, titleOfRun, undoneFace, unsentWhy, type LiveRun, type Mark, type Outcome, type PastRun, type Run, type RunStep, type Sent, type StoredRun } from './operations';
import { ClusterName, Needs, Unknown } from './parts';
import { ChangeHeader, type ChangeAct } from './planned';
import { RefIn } from './refs';
import { notReadyIn, triesIn, type RolloutAct } from './rollout';
import { headFace, isRunning, recoveryAt } from './standing';
import { Explorer } from './steps';
import styles from './views.module.css';
import { accessRequest, age, clock, helmFace, plural, rev, statusProps, when, type Face } from './words';

export type RunAct = Pick<ChangeAct, 'copy' | 'openReleases' | 'recover'> & {
  readonly openRelease: () => void;
  /** Asks the plugin to stop the run that is on screen, after a question of this page. */
  readonly stop: () => void;
  /** Has the host ask the person and stop it, also while the cluster is away. `none` is called where the host does not find or follow the run. Absent in an older one. */
  readonly stopInHost?: ((none: () => void) => void) | undefined;
  readonly review: (to: number) => void;
  /** Opens the choice of a chart and of values for another upgrade. */
  readonly upgrade: () => void;
  /** Opens the upgrade or the install with what was typed for this run. */
  readonly again: (run: LiveRun) => void;
  /** Opens the review of an uninstall. */
  readonly uninstall: () => void;
  readonly openNotes: () => void;
  /** Opens what changed between two stored revisions. */
  readonly compare: (from: number, to: number) => void;
  /** The sign-in that every page of a release has, while its connection needs one. */
  readonly signIn?: (() => void) | undefined;
  /** Reads the run and the release once more. */
  readonly readAgain: () => void;
} & RolloutAct;
export type RunFacts = {
  /** The last run that this page saw step by step. `run` can know less: after a restart of the plugin only storage answers. */
  readonly seen?: LiveRun | undefined;
  readonly run?: Run | undefined;
  /** What the address says of the run. It counts only where nobody knows the run any more. */
  readonly past?: PastRun | undefined;
  /** Why nobody follows it now, and since when. */
  readonly lost?: { readonly since?: string | undefined; readonly reason: string } | undefined;
  readonly denied?: boolean | undefined; readonly reading?: boolean | undefined;
  /** The page was opened for the run of another plan than the one that is here. */
  readonly replaced?: boolean | undefined;
  readonly sent?: Sent | undefined; readonly now: string;
};

const State = ({ face, children }: { readonly face: Face; readonly children: string }) => <Status {...statusProps(face)}>{children}</Status>;
/** Why something went as it did, in one line. What is too long ends in dots, and a tip has all of it. */
const Why = ({ face: { role, label }, text }: { readonly face: Face; readonly text: string }) => <span className={styles.why}><Badge status={role} label={label} focusable={false} /><span {...tip(text)} className={styles.clip}>{text}</span></span>;
/** A word that nobody may miss. The kit keeps a status in one line, and this breaks where it is wider than the page. */
const Told = ({ role, label, children }: { readonly role: Face['role']; readonly label: string; readonly children: string }) => <><Badge status={role} label={label} focusable={false} /><span>{children}</span></>;
/** One line of what is so, with the next action at its end. */
const Line = ({ children, actions, live }: { readonly children: ReactNode; readonly actions?: ReactNode; readonly live?: boolean }) => <div className={styles.row}>
  <div className={styles.facts} data-line role={live ? 'status' : undefined}>{children}</div>{actions && <div className={styles.actions}>{actions}</div>}
</div>;
/** A revision with the status that Helm stored of it. */
const Stored = ({ revision, status, sure = true, still = false }: Pick<Mark, 'revision' | 'status'> & { readonly sure?: boolean; readonly still?: boolean }) => sure && status !== 'Unknown state' ? <State face={helmFace(status)}>{`${rev(revision)} ${still ? 'still ' : ''}${status.toLowerCase()}`}</State>
  : <span className={styles.facts}><Text>{rev(revision)}</Text><Unknown word why={sure ? undefined : `Was ${status.toLowerCase()}`} /></span>;

/** What it waits for. Helm names every object that it looks at. Without a count those are named that can take their time. */
function awaited({ what, objects }: NonNullable<LiveRun['waiting']>, notReady: readonly string[]): readonly string[] {
  if (what !== 'workloads') return objects.map(titleIn);
  return notReady.length ? notReady : objects.filter(id => { const ref = refIn(id); return ref && (isWorkload(ref) || ref.kind === 'Job' || ref.kind === 'PersistentVolumeClaim'); }).map(titleIn);
}
function Waits({ run, now }: { readonly run: LiveRun; readonly now: string }) {
  const { waiting, rollout } = run;
  if (!waiting) return null;
  const { since, until } = waiting, names = awaited(waiting, notReadyIn(rollout)), limit = Date.parse(until) - Date.parse(since), used = Math.min(limit, Math.max(0, Date.parse(now) - Date.parse(since)));
  const text = `${spent(since, now)} of ${spent(since, until)}`;
  return <>
    <span className={styles.bar}><ProgressBar label="Time used" value={limit > 0 ? used / limit * 100 : 100} valueText={text} /></span>
    <span className={styles.time}>{`${spent(since, now)} / ${spent(since, until)}`}</span>
    {names.length > 0 && <Text tone="muted">{some(names, 2)}</Text>}
  </>;
}

const UNCONFIRMED: Face = { role: 'attention', label: 'Stop unconfirmed' }, IN_ACTIVITY: Face = { role: 'attention', label: 'Stop it in Activity' };
/** What the host says of a stop. A later one can have other words. */
function standFace(stands: StopRunResultV1): Face {
  switch (stands) {
    case 'reached': return { role: 'progress', label: 'Stop sent', motion: 'still' };
    case 'asked': return { role: 'progress', label: 'Stop asked', motion: 'still' };
    case 'several': return IN_ACTIVITY;
    default: return UNCONFIRMED;
  }
}
/** What came of the request to stop. The run itself says when it stops. */
function stopFace({ stop }: LiveRun, sent: Sent | undefined, away: boolean): Face | undefined {
  if (stop.requested) return { role: 'progress', label: 'Stop requested', motion: 'still' };
  // Whether the person said yes is not known here before the host answers.
  if (sent?.state === 'asked') return sent.byHost ? undefined : { role: 'progress', label: 'Stopping', motion: 'still' };
  switch (sent?.outcome.status) {
    case undefined: return undefined;
    case 'unsent': return { role: 'attention', label: `Not stopped: ${unsentWhy(sent.outcome.reason)}` };
    // Without the login the runtime says this too, and nobody was asked.
    case 'denied': return away ? IN_ACTIVITY : { role: 'info', label: 'Stop not approved' };
    case 'ok': return { role: 'progress', label: 'Stop sent', motion: 'still' };
    case 'stop': return standFace(sent.outcome.stands);
    case 'cancelled': return UNCONFIRMED;
    // Activity needs no cluster for it.
    case 'error': return away ? IN_ACTIVITY : { role: 'attention', label: `Stop unconfirmed: ${brief(sent.outcome.message)}` };
  }
}
/** What a stop leaves behind, or nothing while the run only looked at the cluster. A stopped change is not taken back. */
export function leftByStop(run: LiveRun): string | undefined {
  const at = run.rollback ?? run, { applied, total } = appliedIn(at), away = run.operation === 'uninstall';
  if (!run.rollback && run.steps.every(({ kind, state }) => kind === 'check' || state === 'queued')) return undefined;
  const done = `${applied} of ${plural(total, 'object')} ${away ? 'deleted' : 'applied'}`;
  return `${done}, and ${away ? 'they stay deleted' : run.rollback ? 'the rollback stays unfinished' : run.operation === 'install' ? 'nothing is uninstalled' : 'nothing is rolled back'}`;
}
/** How many of its objects are done. It stands in one place from the start of the run to its end. */
function Applied({ run }: { readonly run: LiveRun }) {
  const { applied, total } = appliedIn(run);
  return <><span className={styles.bar}><ProgressBar label={run.operation === 'uninstall' ? 'Objects deleted' : 'Objects applied'} value={total ? applied / total * 100 : 0} valueText={`${applied} of ${total}`} /></span><span className={styles.time}>{`${applied}/${total}`}</span></>;
}
/** The stop of a run. It is there too while nobody follows the run: the plugin has it all the same. */
function StopRun({ run, sent, now, away = false, act, connection, release }: { readonly run: LiveRun; readonly act: RunAct; /** Nobody follows the run now. */ readonly away?: boolean } & Pick<RunFacts, 'sent' | 'now'> & Pick<ChangeFacts, 'connection' | 'release'>) {
  const [asking, ask] = useState(false), leaves = leftByStop(run);
  const end = useBegun(asking ? run.id : undefined, () => { ask(false); act.stop(); });
  const { stop, operation } = run, busy = sent?.state === 'asked' && sent.byHost === true, rest = away ? 0 : restOf(sent, now), asked = stopFace(run, sent, away), came = sent?.state === 'over' ? sent.outcome : undefined;
  // One that is only asked for can be asked for again: the plugin can have refused it since, and the host asks the person nothing while it has not.
  const done = came?.status === 'ok' || (came?.status === 'stop' && came.stands === 'reached');
  const own = () => { if (leaves) ask(true); else act.stop(); };
  return <>
    {asked && <State face={asked}>{asked.label}</State>}<Button size="compact" tone="danger" busy={busy}
      disabledReason={busy ? undefined : sent?.state === 'asked' || stop.requested || done ? 'Already requested' : !stop.possible ? 'Storing the result' : rest ? `Ask again in ${rest} s` : undefined} onClick={() => { if (act.stopInHost) act.stopInHost(own); else own(); }}>{leaves || act.stopInHost ? `Stop ${operation}…` : `Stop ${operation}`}</Button>
    {asking && leaves && stop.possible && !stop.requested && sent?.state !== 'asked' && <ConfirmDialog title={`Stop ${operation}`} icon="square" tone="danger" confirmLabel="Stop" subject={{ name: release.name, kind: 'Helm release', meta: `${connection.label} / ${release.namespace}` }} message={leaves}
      details={<ClusterName identity={connection.identity}>{connection.label}</ClusterName>}
      onCancel={() => { ask(false); }} onConfirm={end} />}
  </>;
}
function Working({ run, facts: { sent, now }, act, connection, release }: { readonly run: LiveRun; readonly facts: RunFacts; readonly act: RunAct } & Pick<ChangeFacts, 'connection' | 'release'>) {
  // After a failure the work goes on in the rollback. There is one stop for both.
  const at = run.rollback ?? run, active = at.steps.find(({ state }) => state === 'active');
  const tries = active?.kind === 'hook' ? triesIn(at.rollout, active.object) : undefined;
  // A step that a person stopped is no problem.
  const problems = [run, ...(run.rollback ? [run.rollback] : [])].flatMap(part => part.steps.map(step => ({ step, part, face: stepFace(step, part, false) }))).filter(({ face }) => ['error', 'attention'].includes(face.role)), [problem] = problems;
  return <>
    <Line actions={<StopRun run={run} sent={sent} now={now} act={act} connection={connection} release={release} />}>
      <State face={runFace(at)}>{`${run.rollback ? `${nounOf(run.rollback)}: ` : ''}${active ? nameOfStep(active, at) : runFace(at).label}`}</State>
      {active?.started && !at.waiting && <span className={styles.time}>{spent(active.started, now)}</span>}{tries && <Status role="attention">{tries}</Status>}<Waits run={at} now={now} /></Line>
    <Line live><Applied run={at} />{problem && <><Why face={problem.face} text={`${nameOfStep(problem.step, problem.part)}: ${brief(problem.step.text ?? problem.face.label)}`} />{problems.length > 1 && <Text tone="muted">{`+${problems.length - 1} more`}</Text>}</>}</Line>
  </>;
}

/** Why it ended as it did. The failed step says more than the outcome only when its text is not in there. */
function causeOf({ code, text }: Outcome, failed: RunStep | undefined): string {
  if (code === 'recordUnknown') return 'Cluster did not confirm the result';
  const cause = brief(text).replace(/^The hook [^/\s]+\//, 'Hook '), own = failed?.text ? brief(failed.text).replace(/^It /, '') : 'Failed';
  return own === 'Failed' || text.toLowerCase().includes(own.toLowerCase()) ? cause : `${cause}: ${own}`;
}
/** What an install that did not succeed made, or what another change did not delete, and what is still there. Each leads to its page, where the plugin has one. */
function leftOver({ outcome, steps }: LiveRun): readonly { readonly name: string; readonly meta?: string }[] {
  const spared = steps.filter(({ kind, result }) => kind === 'object' && (result === 'kept' || result === 'notOurs')).map(step => ({ name: step.name ?? step.id, meta: step.result === 'kept' ? 'Kept' : 'Not ours' }));
  return outcome ? [...outcome.left.map(name => ({ name })), ...outcome.unread.map(name => ({ name, meta: 'Not read' })), ...spared] : [];
}
function LeftOver({ connection, run, act }: { readonly connection: ChangeFacts['connection']; readonly run: LiveRun; readonly act: RunAct }) {
  const left = leftOver(run), ids = new Map(run.steps.map(({ name, object }) => [name, object]));
  if (!left.length) return null;
  return <SectionCard title="Left in cluster" count={left.filter(({ meta }) => meta !== 'Not read').length}><div className={styles.left}><ListRows label="Left in cluster" rows={left.map(({ name, meta }) => {
    const id = ids.get(name), openIt = id === undefined ? undefined : act.openObject(id), row = { id: name, title: id === undefined ? name.replace('/', ' ') : <RefIn connection={connection} id={id} />, meta };
    return openIt ? { ...row, onActivate: openIt } : row;
  })} /></div></SectionCard>;
}
/** What to do after a change that did not succeed. An install that failed keeps its name: an uninstall frees it, and an upgrade goes on from there. */
function Again({ run, act }: { readonly run: LiveRun; readonly act: RunAct }) {
  const { operation, to, record, options } = run;
  if (operation === 'install' && !record) return <Button size="compact" icon="plus" onClick={() => { act.again(run); }}>Install again…</Button>;
  if (operation === 'install') return <>{options.copyOf && <Button size="compact" icon="copy" onClick={() => { act.again(run); }}>Copy again…</Button>}<Button size="compact" icon="arrow-up" onClick={act.upgrade}>Upgrade…</Button><Button size="compact" icon="trash" tone="danger" onClick={act.uninstall}>Uninstall…</Button></>;
  if (operation === 'uninstall') return <Button size="compact" icon="refresh" onClick={act.uninstall}>Plan again…</Button>;
  return <Button size="compact" icon="refresh" onClick={() => { if (to === undefined) act.again(run); else act.review(to); }}>Plan again…</Button>;
}
/** The facts of an end in one line. What a person has to act on comes first and is always there: only that can make the line taller. Of the others those that do not fit are a number, which opens them in place. */
function Facts({ weighty, others }: { readonly weighty: readonly ReactNode[]; readonly others: readonly ReactNode[] }) {
  const box = useRef<HTMLDivElement>(null), [fits, setFits] = useState(others.length), [open, setOpen] = useState(false), left = others.length - fits;
  useLayoutEffect(() => {
    const { current } = box;
    if (!current) return;
    // Those that do not fit are on a line below, which is out of sight.
    const measure = () => { const items = [...current.children] as HTMLElement[], top = items[0]?.offsetTop, over = items.findIndex(item => item.offsetTop !== top || item.offsetLeft - current.offsetLeft + item.offsetWidth > current.clientWidth + 1); setFits(over < 0 ? items.length : over); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(current);
    return () => { observer.disconnect(); };
  }, [others.length, open]);
  return <div className={styles.ends} data-open={open || undefined}>
    {weighty.length > 0 && <div className={styles.weighty}>{weighty.map((item, index) => <span key={index}>{item}</span>)}</div>}
    <div ref={box} className={styles.others}>{others.map((item, index) => <span key={index} data-over={(!open && index >= fits) || undefined}>{item}</span>)}</div>
    <span className={styles.rest} data-over={(!open && left === 0) || undefined}><Button size="row" variant="ghost" aria-expanded={open} onClick={() => { setOpen(last => !last); }}>{open ? 'Less' : `+${left}`}</Button></span>
  </div>;
}
function Finished({ run, facts, act }: { readonly run: LiveRun; readonly facts: ChangeFacts; readonly act: RunAct }) {
  const { outcome, record, to, result, rollback, state } = run;
  if (!outcome) return null;
  const failed = run.steps.find(step => stepFace(step, run, false).role === 'error');
  const suspect = outcome.stillRunning[0] ?? (failed?.object && state === 'failed' && !(failed.planned === 'create' && failed.result === 'failed') ? failed.object : outcome.notReady[0]);
  // What was taken away again has no page any more.
  const away = run.operation === 'uninstall', gone = outcome.uninstalled === 'succeeded' || (away && state === 'succeeded'), openIt = suspect === undefined || gone ? undefined : act.openObject(suspect), previous = record?.previous;
  const { head } = facts, undone = undoneFace(run), noted = state === 'succeeded' && !away && head?.number === result && facts.record && valueOf(facts.record.notes) !== undefined, lostData = [...new Set([...outcome.lostData, ...(rollback?.outcome?.lostData ?? [])])];
  // Of a rollback the target is known, so the other revision is another choice. Of an upgrade it is the way back.
  const back = previous && previous.revision !== to && state !== 'refused' && outcome.rolledBack !== 'succeeded' ? previous.revision : undefined;
  // Of an install and an uninstall it stands apart what they left.
  const untouched = state === 'failed' && (run.operation === 'upgrade' || run.operation === 'rollback') && !hasChanged(run);
  const unclear = run.steps.filter(({ kind, state }) => kind === 'object' && state === 'unknown').map(step => nameOfStep(step, run)), doubt = state === 'unknown' || outcome.code === 'internal';
  const unread = outcome.unread.length, left = leftOver(run).length - unread;
  const shown = (items: readonly (ReactNode | false | null | undefined)[]) => items.filter(item => item !== false && item !== null && item !== undefined);
  const undo = undone && <State key="undo" face={undone}>{undone.label}</State>, undoFailed = [outcome.rolledBack, outcome.uninstalled].some(how => how !== undefined && how !== 'no' && how !== 'succeeded');
  const weighty = shown([
    undoFailed && <Told key="undo" role={undone!.role} label={undone!.role === 'error' ? 'Failed' : 'Not done'}>{undone!.label}</Told>,
    lostData.length > 0 && <Told key="lost" role="error" label="Deleted">{`Data deleted: ${some(lostData, 2)}`}</Told>,
    outcome.stillRunning.length > 0 && <Told key="running" role="attention" label="Warning">{`May still run: ${some(outcome.stillRunning.map(titleIn), 2)}`}</Told>,
    left > 0 && <Told key="left" role="attention" label="Warning">{`${left} left in cluster`}</Told>,
    unread > 0 && <Told key="unread" role="attention" label="Warning">{`${unread} not read`}</Told>,
  ]);
  const others = shown([
    untouched && didNothing(run) ? <Text key="done">Nothing changed</Text> : away && !gone && !doubt && outcome.notApplied > 0 && outcome.applied === 0 && outcome.unknown === 0 ? <Text key="done">Nothing deleted</Text> : <span key="done" className={styles.facts}><Applied run={run} /></span>,
    record ? <Stored key="record" {...record} sure={record.settled || state !== 'unknown'} /> : doubt ? <Stored key="record" revision={result} status="Unknown state" /> : !gone && !away && <Text key="record" tone="muted">{`${rev(result)} not stored`}</Text>,
    rollback?.record && <Stored key="undone" {...rollback.record} sure={rollback.record.settled || rollback.state !== 'unknown'} />,
    !undoFailed && undo,
    outcome.unknown > 0 && <Badge key="unknown" icon="circle-help" label="Unknown" count={outcome.unknown} detail={some(unclear)} />,
    outcome.code !== 'notReady' && outcome.notReady.length > 0 && <Status key="notReady" role="attention">{`Not ready: ${some(outcome.notReady.map(titleIn), 2)}`}</Status>,
    previous && !rollback && <Stored key="previous" {...previous} still={untouched && previous.status === 'Deployed'} />,
    head && head.number > (rollback?.result ?? result) && <Text key="newer" tone="muted">{`${rev(head.number)} is newer`}</Text>,
  ]);
  return <>
    <Line live actions={<>
      {noted && <Button size="compact" icon="file-text" onClick={act.openNotes}>Release notes</Button>}
      {act.signIn && <Button size="compact" variant="primary" onClick={act.signIn}>Sign in</Button>}
      {openIt && <Button size="compact" variant={act.signIn ? undefined : 'primary'} onClick={openIt}>{`Open ${refIn(suspect)?.kind ?? 'object'}`}</Button>}
      {outcome.code === 'recordUnknown' && run.recoverable && <Button size="compact" icon="refresh" onClick={act.readAgain}>Read again</Button>}
      {run.recoverable ? act.recover && <Button size="compact" onClick={act.recover}>Review recovery…</Button>
        : state !== 'succeeded' && state !== 'unknown' && outcome.code !== 'takenOver' && outcome.code !== 'namespaceGoes' && <>{back !== undefined && <Button size="compact" icon="undo" onClick={() => { act.review(back); }}>{`Review rollback to ${rev(back)}…`}</Button>}
          <Again run={run} act={act} /></>}
    </>}><Why face={runFace(run)} text={causeOf(outcome, failed)} /></Line>
    <div className={styles.row}><Facts weighty={weighty} others={others} /></div>
  </>;
}

/** Only storage answers: the plugin was started again, or Omniview never ran anything here. */
const OnlyStored = ({ run, facts, now, act }: { readonly run: StoredRun; readonly facts: ChangeFacts; readonly now: string; readonly act: RunAct }) =>
  <Line live actions={run.recoverable && (act.recover ? <Button size="compact" onClick={act.recover}>Review recovery…</Button> : <Text tone="muted">{recoveryAt(facts, now)}</Text>)}>{facts.head && isRunning(facts) && facts.head.number === run.record.revision ? <State face={headFace({ ...facts, head: facts.head })}>{`${rev(run.record.revision)} ${headFace({ ...facts, head: facts.head }).label.toLowerCase()}`}</State> : <Stored {...run.record} />}</Line>;

/** The run of this page, of which only its own record is left. */
function Kept({ run, past, facts, seen, now, act }: { readonly now: string; readonly run: StoredRun; readonly past: PastRun; readonly facts: ChangeFacts; readonly seen: boolean; readonly act: RunAct }) {
  const items = facts.revisions?.items ?? [], stored = storedOf(past, items), before = items.find(({ number }) => number === past.from), { head } = facts, why = pastCause(past, stored);
  // The record that can be recovered is the newest one.
  const mine = run.recoverable && run.record.revision === past.revision && stored !== undefined, recover = mine ? act.recover : undefined, wait = mine ? recoveryAt(facts, now, true) : undefined;
  return <>
    <Line live actions={<>
      {stored && before && <Button size="compact" icon="file-diff" onClick={() => { act.compare(before.number, stored.number); }}>{`Compare with ${rev(before.number)}`}</Button>}
      {recover ? <Button size="compact" onClick={recover}>Review recovery…</Button> : wait && <Text tone="muted">{wait}</Text>}
    </>}>
      {why && <State face={pastFace(past, stored)}>{why}</State>}
      {stored ? <Stored revision={stored.number} status={stored.status} /> : <Text tone="muted">{`Record of ${rev(past.revision)} not found`}</Text>}
      {before && <Stored revision={before.number} status={before.status} />}
      {head && head.number > past.revision && <Text tone="muted">{`${rev(head.number)} is newer`}</Text>}
    </Line>
    <Line><Text tone="muted">{seen ? 'Steps end at the restart' : NOT_KEPT}</Text></Line>
  </>;
}
const NOT_KEPT = 'Steps are not kept after a restart';

function headerState({ run, lost, reading, denied }: RunFacts, seen: LiveRun | undefined, how: Face | undefined): PageHeaderState {
  if (denied) return { role: 'attention', label: 'No access' };
  // How a run ended stays true when nobody can follow it any more.
  const last = run ?? seen, ended = last?.source === 'live' && isOver(last) ? last : undefined;
  if (lost && ended) { const { role, label } = runFace(ended); return { role, label }; }
  if (lost) return { role: 'attention', label: 'Unknown' };
  if (run?.source === 'live') { const face = runFace(run); return face.role === 'progress' ? { role: 'progress', label: face.label, motion: 'auto' } : { role: face.role, label: face.label }; }
  if (how) return { role: how.role, label: how.label };
  return run ? { role: 'attention', label: seen ? 'Steps lost' : 'Run unknown' } : reading ? { role: 'progress', label: 'Reading', motion: 'auto' } : { role: 'stopped', label: 'No run' };
}

export function RunView({ facts, run: read, act }: { readonly facts: ChangeFacts; readonly run: RunFacts; readonly act: RunAct }) {
  const { release, connection } = facts, { run, seen, lost, denied, reading, replaced, now } = read;
  // The steps of a run that only storage knows of now are the last that were seen.
  const shown = run?.source === 'live' ? run : seen, blind = lost !== undefined || run?.source !== 'live';
  const over = shown !== undefined && !blind && shown.ended, part = shown?.rollback ?? shown, step = part && focusOf(part), unlisted = shown ? appliedIn(shown).unlisted : 0;
  // An install that stored nothing or took it away again, and an uninstall that deleted the history, leave no release to open.
  const none = over && (shown.operation === 'install' || (shown.operation === 'uninstall' && shown.state === 'succeeded')) && !shown.record && shown.state !== 'unknown' && shown.outcome?.code !== 'internal';
  const past = run?.source === 'storage' ? read.past : undefined, items = facts.revisions?.items ?? [], stored = past && storedOf(past, items), older = past && items.find(({ number }) => number === past.from)?.version;
  // Whether the chart moved is known only with both records.
  const title = shown ?? (past && { ...past, chart: stored?.version && older ? { name: '', from: older, to: stored.version } : undefined });
  const way: PageHeaderCommand[] = (run || seen) && !none ? [{ id: 'release', label: 'Open release', icon: 'package', onSelect: act.openRelease }] : [];
  return <ViewFrame label={`Run of ${release.name}`} fill header={<ChangeHeader title={title ? titleOfRun(title, release.name) : `Run of ${release.name}`} crumb="Rollout" icon="activity" facts={facts} act={act} state={headerState(read, seen, past && pastFace(past, stored))} secondary={way}
    lines={shown ? [...(shown.operation === 'install' && shown.chart ? [{ text: `${shown.chart.name} ${shown.chart.to}` }] : []), ...(shown.chart?.origin ? [{ text: shown.chart.origin, icon: 'database' as const }] : []), { text: revStep(shown.base ?? shown.from, shown.result) }, { text: blind ? clock(shown.started, true) : spent(shown.started, over || now), icon: 'clock' }]
      // The time in the record of an uninstall is that of the change before it.
      : past ? [{ text: revStep(past.from, past.revision) }, ...(past.operation === 'uninstall' ? [] : [{ text: when(past.at, now), icon: 'clock' as const }])] : []} />}>
    <div className={styles.run}>
      {replaced && <Notice tone="warning" title="Newer run shown" />}
      {!run && !seen ? denied ? <Needs needs={`list secrets in ${release.namespace}`} copy={act.copy} text={accessRequest(connection.label, `list secrets in ${release.namespace}`, 'It shows the run of a Helm release.')} />
        : lost ? <Notice tone="warning" title={lost.reason} actions={act.signIn && <Button size="compact" onClick={act.signIn}>Sign in</Button>} /> : reading ? <LoadingBody label="Run" columns={2} /> : <EmptyState icon="activity" title="No run" action={{ label: 'Open release', onSelect: act.openRelease }} />
        : <section className={styles.status} aria-label="Run status">
          {lost && shown && !isOver(shown) ? <Line live actions={<>{act.signIn && <Button size="compact" onClick={act.signIn}>Sign in</Button>}{run?.source !== 'storage' && (shown.stop.possible || shown.stop.requested) && <StopRun run={shown} sent={read.sent} now={now} away act={act} connection={connection} release={release} />}</>}><Status role="attention">{`Was ${step ? `at ${nameOfStep(step, part)}` : runFace(shown).label.toLowerCase()}`}</Status>{lost.since && <span {...tip(clock(lost.since, true))} className={styles.time}>{`${age(lost.since, now)} ago`}</span>}</Line>
            : run?.source === 'storage' ? past ? <Kept run={run} past={past} facts={facts} seen={seen !== undefined} now={now} act={act} /> : <><OnlyStored run={run} facts={facts} now={now} act={act} />{!seen && <Line><Text tone="muted">{NOT_KEPT}</Text></Line>}</>
            : isActive(shown) ? <Working run={shown} facts={read} act={act} connection={connection} release={release} /> : shown && <Finished run={shown} facts={facts} act={act} />}
        </section>}
      {shown && <Explorer key={shown.id} run={shown} release={release} connection={connection} now={now} lost={blind} act={act} aside={unlisted > 0 && <Badge icon="circle-help" label="Objects not listed" count={unlisted} />} />}
      {shown && !blind && <LeftOver connection={connection} run={shown} act={act} />}
    </div>
  </ViewFrame>;
}
