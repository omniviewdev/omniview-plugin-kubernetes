import { Badge, Button, EmptyState, InspectorPanel, ListRows, Pipeline, PipelineTree, SearchField, SegmentedControl, Text, Timeline, Toolbar, type IconName, type PipelineTreeRow, type TimelineRow, type VisualRef } from '@omniviewdev/kit';
import { useMemo, useState, type ReactNode } from 'react';

import type { Connection, ReleaseName } from './facts';
import { glyphOf, isWorkload } from './objects';
import { appliedIn, brief, focusOf, nameOfStep, nounOf, plannedWord, refIn, runFace, spent, stepFace, type LiveRun, type Phase, type RunStep, type StepState } from './operations';
import { Clock } from './parts';
import { explains, RolloutView, type RolloutAct } from './rollout';
import styles from './views.module.css';
import { clock, face, statusProps, type Face } from './words';

// The steps of a run as its record names them. The record holds when each of them began and ended, so the events and the times come from there and from nothing else.

/** A stage of the run, with the steps under it. One that has a single step is that step. */
type Stage = { readonly id: string; readonly label: string; readonly icon: IconName; readonly steps: readonly RunStep[]; readonly single: boolean };
const stages: readonly { readonly id: string; readonly phases: readonly Phase[]; readonly label: string; readonly icon: IconName; readonly single?: boolean }[] = [
  { id: 'prepare', phases: ['check', 'namespace', 'record'], label: 'Prepare', icon: 'package' }, { id: 'crds', phases: ['crds'], label: 'CRDs', icon: 'puzzle' }, { id: 'before', phases: ['before'], label: 'Pre-', icon: 'workflow' }, { id: 'apply', phases: ['apply'], label: 'Apply', icon: 'layers' },
  { id: 'wait', phases: ['wait'], label: 'Readiness', icon: 'activity', single: true }, { id: 'after', phases: ['after'], label: 'Post-', icon: 'workflow' }, { id: 'result', phases: ['result'], label: 'Record result', icon: 'database', single: true },
];
/** Helm calls the hooks of an uninstall by what they surround. */
const deleting: Readonly<Record<string, string>> = { before: 'Pre-delete', apply: 'Delete', wait: 'Removal', after: 'Post-delete' };
const stagesOf = ({ steps, operation }: LiveRun): readonly Stage[] => stages.flatMap(({ phases, single = false, label, ...stage }) => {
  const own = steps.filter(({ phase }) => phases.includes(phase));
  return own.length ? [{ ...stage, label: (operation === 'uninstall' && deleting[stage.id]) || (label.endsWith('-') ? `${label}${operation}` : label), single, steps: own }] : [];
});

const done: readonly StepState[] = ['passed', 'skipped'];
/** A stage in one word. It is as bad as the worst of its steps, and it passed only when each of them did. */
function stageFace({ id, steps }: Stage, run: LiveRun, lost: boolean): Face {
  const { applied, total } = appliedIn(run), objects = id === 'apply', due = steps.filter(({ planned }) => planned !== 'skip');
  if (!due.length) return stepFace(steps[0], run, lost);
  const passed = objects ? applied : due.filter(({ state }) => state === 'passed').length, all = objects ? total : due.length;
  const worst = steps.find(({ state }) => state === 'failed') ?? steps.find(({ state }) => state === 'unknown');
  if (worst) { const shown = stepFace(worst, run, lost); return objects && all > 1 ? { ...shown, label: `${shown.label}, ${passed} of ${all}` } : shown; }
  if (passed === all) return face('healthy', 'Passed');
  const active = steps.find(({ state }) => state === 'active');
  if (active || (passed > 0 && !steps.every(({ state }) => done.includes(state)))) return all > 1 ? face(lost ? 'attention' : 'progress', `${passed} of ${all}`) : stepFace(active!, run, lost);
  return passed > 0 ? face('stopped', `${passed} of ${all}`) : stepFace(steps[0], run, lost);
}
const first = (moments: readonly (string | undefined)[]) => moments.filter(at => at !== undefined).sort()[0];
function timeOf(steps: readonly RunStep[], now: string, lost: boolean) {
  const started = first(steps.map(step => step.started)), active = steps.some(({ state }) => state === 'active');
  const ended = steps.map(({ ended: at }) => at).filter(at => at !== undefined).sort().at(-1);
  // Nobody saw how long work went on after the source was lost.
  const to = active ? lost ? undefined : now : ended;
  return started && to ? { started, to } : undefined;
}
const stepIcons: Record<RunStep['kind'], IconName> = { check: 'shield', namespace: 'folder-tree', definition: 'puzzle', record: 'database', hook: 'workflow', object: 'box', wait: 'activity', result: 'database' };
function glyphFor(step: RunStep, connection: Connection): VisualRef {
  const ref = step.object === undefined ? undefined : refIn(step.object);
  return ref ? glyphOf(connection, ref) : { fallback: stepIcons[step.kind] };
}

type Event = { readonly id: string; readonly at: string; readonly face: Face; readonly name: string; readonly result: string; /** What went wrong. */ readonly why?: string | undefined };
/** One event for each step that began, the newest first. A step that ended says how. */
function eventsOf(run: LiveRun, scope: ReadonlySet<string> | undefined, query: string): readonly Event[] {
  const wanted = query.trim().toLowerCase();
  const told = run.steps.filter(({ id, started }) => started && (!scope || scope.has(id))).map((step): Event => {
    const { id, started, ended, state, text } = step, shown = stepFace(step, run, false), why = text && state !== 'passed' && brief(text) !== shown.label ? brief(text) : undefined;
    return { id, at: ended ?? started!, face: shown, name: nameOfStep(step, run), result: ended ? shown.label : 'Started', why };
  });
  const asked: readonly Event[] = !scope && run.stop.requested ? [{ id: 'stop', at: run.stop.requested, face: face('attention', 'Warning'), name: 'Stop', result: 'Requested' }] : [];
  // Two events of one second keep the order of the steps, the newest first.
  return [...told, ...asked].map((event, index) => ({ event, index })).sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at) || b.index - a.index).map(({ event }) => event).filter(({ name, result, why }) => !wanted || `${name} ${result} ${why ?? ''}`.toLowerCase().includes(wanted));
}
const Events = ({ events, empty }: { readonly events: readonly Event[]; readonly empty: string }) => <div className={styles.events}>{events.length ? <ListRows label="Events" rows={events.map(({ id, at, face: { role, label }, name, result, why }) => ({
  id, icon: <Badge status={role} label={label} focusable={false} />, title: <><span className={styles.moment}><Clock at={at} /></span>{name}</>, detail: why, meta: result }))} /> : <EmptyState compact icon="activity" title={empty} />}</div>;

/** Pods come of a wait for workloads, and of a hook that is a Job or a Pod. An uninstall watches none. */
const waitsForPods = ({ operation, options, steps }: LiveRun) => operation !== 'uninstall' && steps.some(({ kind, object, planned }) => {
  const ref = object === undefined || planned === 'skip' ? undefined : refIn(object);
  return ref !== undefined && (kind === 'hook' ? ref.kind === 'Job' || ref.kind === 'Pod' : kind === 'object' && options.wait === 'workloads' && isWorkload(ref));
});

const axes = [1, 2, 3, 4, 5, 10, 15, 30, 60];
function Timing({ run, rows, now, selected, onSelect }: { readonly run: LiveRun; readonly rows: readonly PipelineTreeRow[]; readonly now: string; readonly selected: string; readonly onSelect: (id: string) => void }) {
  const at = (moment: string) => Math.max(0, Date.parse(moment) - Date.parse(run.started)) / 60_000;
  const byId = new Map(run.steps.map(step => [step.id, step]));
  const line = (row: PipelineTreeRow, depth: number): TimelineRow[] => {
    const step = byId.get(row.id), time = step && timeOf([step], now, false);
    return [{ id: row.id, label: row.label, depth, visual: row.visual, status: row.role, queued: row.queued, duration: row.elapsed, value: row.status.length < 12 ? row.status : undefined,
      spans: time ? [{ from: at(time.started), to: at(time.to), label: row.label, tone: row.role === 'error' ? 'error' : row.role === 'healthy' ? 'success' : row.role === 'progress' ? 'info' : 'muted' }] : [] }, ...(row.children ?? []).flatMap(child => line(child, depth + 1))];
  };
  const length = at(run.ended ?? now);
  return <Timeline label="Step durations" rows={rows.flatMap(row => line(row, 0))} labelWidth={200} domain={[0, axes.find(end => end >= length) ?? length]} format={value => { const seconds = Math.round(value * 60); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; }}
    selectedId={selected} onSelect={onSelect} />;
}

type ExplorerProps = {
  readonly run: LiveRun; readonly release: ReleaseName; readonly connection: Connection; readonly now: string;
  /** Nobody follows the run now. */
  readonly lost: boolean;
  readonly act: RolloutAct;
  /** What stands beside the search. */
  readonly aside?: ReactNode;
};
/** The steps of a run. An upgrade that failed and is rolled back has two parts, each with its own steps, and the later one is shown until a person chooses. */
export function Explorer({ run, ...rest }: ExplorerProps) {
  // What a person looks at stays when the rollback begins. Its name in the choice says how it goes.
  const { rollback } = run, [part, setPart] = useState<'upgrade' | 'rollback'>(rollback ? 'rollback' : 'upgrade');
  const shown = rollback && part === 'rollback' ? rollback : run;
  // The place of the rollback is there from the start, where a failure leads to one.
  const parts = rollback !== undefined || (run.operation === 'upgrade' && run.options.onFailure === 'rollback');
  // The upgrade itself ended when its rollback began, although its run goes on.
  return <section className={styles.explorer} aria-label="Run steps" data-parts={parts || undefined}>
    {parts && <div className={styles.tools}><SegmentedControl<'upgrade' | 'rollback'> label="Part of the run" value={part} onValueChange={setPart} options={[
      { value: 'upgrade', label: `Upgrade: ${(run.ended || !rollback ? runFace(run).label : 'Failed').toLowerCase()}` },
      rollback ? { value: 'rollback', label: `${nounOf(rollback)}: ${runFace(rollback).label.toLowerCase()}` } : { value: 'rollback', label: 'Rollback', disabledReason: 'Only after a failure' }]} /></div>}
    <Steps key={shown.id} run={shown} {...rest} />
  </section>;
}
function Steps({ run, release, connection, now, lost, act, aside }: ExplorerProps) {
  const rollout = run.rollout && (run.rollout.items.length > 0 || run.rollout.partial) ? run.rollout : undefined;
  // The Pods come first in a run that waits for some, from its start to its end: what a person looks at changes by no step. Of a run that was over when they came they do where one of them is why it failed.
  const [late] = useState(run.ended !== undefined), hasPods = rollout !== undefined || (!late && waitsForPods(run));
  const [picked, setMode] = useState<'rollout' | 'events' | 'timing'>(), mode = picked === 'rollout' && !hasPods ? 'events' : picked ?? (hasPods && (!late || explains(run)) ? 'rollout' : 'events');
  // The other view calls with a number. Its room is there from the start.
  const wrong = run.steps.filter(step => ['error', 'attention'].includes(stepFace(step, run, lost).role)).length, failing = rollout?.items.reduce((sum, { current, previous }) => sum + current.failing + (previous?.failing ?? 0), 0) ?? 0;
  const [selected, setSelected] = useState<string>(), [query, setQuery] = useState('');
  const [folded, setFolded] = useState<readonly string[]>();
  const list = useMemo(() => stagesOf(run), [run]);
  const rows = list.map((stage): PipelineTreeRow => {
    const item = (steps: readonly RunStep[], id: string, label: string, shown: Face): Omit<PipelineTreeRow, 'visual' | 'children'> => {
      const time = timeOf(steps, now, lost);
      return { id, label, status: shown.label, role: shown.role, queued: steps.every(({ state }) => state === 'queued'), elapsed: time && spent(time.started, time.to), issue: shown.role === 'error' || shown.role === 'attention' };
    };
    const whole = item(stage.steps, stage.single ? stage.steps[0].id : stage.id, stage.label, stageFace(stage, run, lost));
    return { ...whole, visual: { fallback: stage.icon }, ...(stage.single ? {} : { children: stage.steps.map(step => ({ ...item([step], step.id, nameOfStep(step, run), stepFace(step, run, lost)), visual: glyphFor(step, connection) })) }) };
  });
  // A long stage in which nothing asks for a look stays closed until a person opens it.
  const collapsed = folded ?? rows.filter(({ role, children = [] }) => role !== 'error' && role !== 'attention' && children.length > 6).map(({ id }) => id);
  const focus = focusOf(run), marked = selected ?? focus?.id ?? '';
  const stage = rows.find(({ id, children }) => id === marked || children?.some(child => child.id === marked));
  const step = selected === undefined ? undefined : run.steps.find(({ id }) => id === selected);
  const chosen = list.find(({ id }) => id === selected);
  const scope = useMemo(() => step ? new Set([step.id]) : chosen ? new Set(chosen.steps.map(({ id }) => id)) : undefined, [step, chosen]);
  const events = useMemo(() => eventsOf(run, scope, query), [run, scope, query]);
  const live = !lost && run.ended === undefined;
  const openIt = step?.object ? act.openObject(step.object) : undefined, shown = step && stepFace(step, run, lost);
  /** A stage that made Pods leads to them, and every other one to its events. */
  const selectStage = (id: string) => {
    const steps = list.find(({ id: own, single, steps: [first] }) => id === (single ? first.id : own))?.steps ?? [], hooks = rollout?.items.filter(({ hook }) => hook).map(({ id: object }) => object);
    setSelected(id);
    if (mode !== 'timing') setMode(rollout && steps.some(({ kind, object }) => kind === 'wait' || (kind === 'hook' && object && hooks?.includes(object))) ? 'rollout' : 'events');
  };
  return <>
    <div className={styles.stages}><Pipeline label="Stages" live={live} selectedId={stage?.id} onSelect={selectStage} columns={rows.map(row => [{ id: row.id, label: row.label, status: row.status, role: row.role, queued: row.queued, elapsed: row.elapsed }])} /></div>
    <div className={styles.tools}><Toolbar label="Run evidence" size="compact"
      start={<SegmentedControl<'rollout' | 'events' | 'timing'> label="Evidence" value={mode} onValueChange={setMode} options={[...(hasPods ? [{ value: 'rollout' as const, label: 'Rollout', count: failing }] : []), { value: 'events', label: 'Events', count: wrong }, { value: 'timing', label: 'Timing' }]} />}
      end={mode === 'events' && <>{aside}{selected !== undefined && <Button size="row" variant="ghost" onClick={() => { setSelected(undefined); }}>All events</Button>}<SearchField label="Find in events" placeholder="Find in events" size="row" value={query} onValueChange={setQuery} /></>} /></div>
    {mode === 'rollout' ? rollout ? <RolloutView run={run} rollout={rollout} release={release} connection={connection} now={now} act={act} /> : <div className={styles.rollout}><EmptyState compact icon="activity" title={run.ended ? 'No Pods' : 'No Pods yet'} action={run.ended && wrong > 0 ? { label: 'Show events', onSelect: () => { setMode('events'); } } : undefined} /></div> : mode === 'timing' ? <div className={styles.timing}><Timing run={run} rows={rows} now={now} selected={marked} onSelect={setSelected} /></div>
      : <div className={styles.steps}>
        <PipelineTree label="Steps" rows={rows} selectedId={marked} onSelect={setSelected} collapsedIds={collapsed} onCollapsedIdsChange={setFolded} live={live} />
        <div className={styles.evidence} data-step={step ? true : undefined}>
          {step && shown && <section className={styles.detail} aria-label={`Step ${nameOfStep(step, run)}`}>
            <InspectorPanel title={nameOfStep(step, run)} visual={glyphFor(step, connection)} onClose={() => { setSelected(undefined); }} status={{ label: shown.label, ...(step.state === 'queued' ? { role: 'progress' as const, queued: true } : statusProps(shown)) }}
              rows={[...(step.planned ? [{ label: 'Planned', value: plannedWord(step.planned) }] : []), ...(step.started ? [{ label: 'Started', value: clock(step.started, true) }] : []), ...(step.ended && step.started ? [{ label: 'Ended', value: clock(step.ended, true) }] : [])]}
              primary={openIt && { label: `Open ${refIn(step.object!)?.kind ?? 'object'}`, onSelect: openIt }}>
              {step.text && <Text>{brief(step.text)}</Text>}
            </InspectorPanel>
          </section>}
          <Events events={events} empty={query ? 'No matching events' : 'Not started'} />
        </div>
      </div>}
  </>;
}
