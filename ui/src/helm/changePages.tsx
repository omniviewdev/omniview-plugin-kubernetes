import { jsonToValue, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useAffected } from './useAffected';
import { awayFor, limitIn, optionParams, optionsIn, storageIn, textOf, useChange, useMoved, useReview, useFresh, useNews } from './change';
import { copyParams } from './copying';
import type { PodReader } from './contribution';
import { dropDraft, typedGone } from './drafts';
import { feedOf } from './host';
import { lookOf, useChartVisual } from './look';
import { send, stopInHost, useKeptLogs, usePlan, useSent, type Subject } from './operate';
import { PLAN_RECOVERY, PLAN_ROLLBACK, PLAN_UNINSTALL, recoveryPlanOf, rollbackPlanOf, STOP, uninstallPlanOf } from './operations';
import type { ReleaseProps } from './pages';
import { COPY_PAGE, INSTALL_PAGE, RECOVERY_PAGE, RELEASE_PAGE, UPGRADE_PAGE } from './releases';
import { useNow } from './source';
import { useUninstall } from './uninstallDialog';
import { useKept, useStored, written } from './useRelease';
import { homeOf } from './views/facts';
import { movedRecord, noPast, pastIn, pastOf, pastParams, refIn, type LiveRun } from './views/operations';
import { openable } from './views/objects';
import { Recovery } from './views/recovery';
import { NoTarget, Review } from './views/review';
import type { PodEvidence as Evidence, PodQuestion } from './views/rollout';
import { RunView } from './views/run';
import { UninstallReview } from './views/uninstall';
import { rev } from './views/words';

// The pages of a change of a release. Each of them follows the release and its run, so that a page never says more than those two do.

export function RollbackReview(props: ReleaseProps) {
  const { plugin, params, release, act, missing, facts, subject, reach, now: clock, run } = useChange(props);
  const { openPage } = props.context;
  const to = Number(/^r(\d+)$/.exec(params.to ?? '')?.[1] ?? 0);
  const options = optionsIn(params, 'rollback'), { wait, onFailure } = options, storage = facts && storageIn(facts);
  // A repair of a revision that is not deployed any more would take back what came after it, so the plugin refuses that.
  const repair = params.repair === '1';
  const input = useMemo(() => storage && to ? { to, ...(repair ? { repair } : {}), wait, onFailure, storage } : undefined, [to, repair, wait, onFailure, storage]);
  const planning = usePlan(plugin, subject, PLAN_ROLLBACK, input, useCallback((answer: Value) => rollbackPlanOf(answer, release, to), [release, to]));
  const { standing, ...own } = useReview({ plugin, planning, subject, facts, run, reach, clock, openRun: act.openRun, input, timeout: limitIn(params), noted: params.note ?? '', about: `${release.namespace}/${release.name}` });
  const asked = textOf(planning.plan, params), chosen = useKept(asked?.chosen);
  const texts = { before: useStored(plugin, subject, release, asked?.before, chosen, true), after: useStored(plugin, subject, release, asked?.after, chosen) };
  const affected = useAffected(plugin, subject, planning.plan?.id);
  if (!facts) return missing;
  if (!to) return <NoTarget openHistory={() => { props.context.openPage?.({ page: RELEASE_PAGE, params: { ...release, tab: 'history' } }); }} />;
  return <Review facts={facts} to={to} options={options} standing={standing} affected={affected} asked={asked} texts={texts} act={{
    ...act, ...own, change: next => { act.setParams(optionParams({ ...options, ...next })); },
    openText: (object, hook) => { act.setParams({ sheet: 'manifest', object, hook: hook ? '1' : undefined }); },
    openObject: object => { const ref = refIn(object), target = ref && props.objectTarget({ ...ref, namespace: ref.namespace ?? homeOf(facts.release) }); return openable(target) && openPage ? () => { openPage(target!); } : undefined; },
  }} />;
}

export function Uninstall(props: ReleaseProps) {
  const { plugin, params, release, act, missing, facts, subject, reach, now: clock, run } = useChange(props);
  const options = optionsIn(params, 'uninstall'), { skipHooks } = options, storage = facts && storageIn(facts);
  // Of an uninstalled release the history is all there is, so it cannot be what stays.
  const keepHistory = options.keepHistory === true && facts?.head.status !== 'Uninstalled';
  const input = useMemo(() => storage ? { keepHistory, skipHooks: skipHooks === true, storage } : undefined, [keepHistory, skipHooks, storage]);
  const planning = usePlan(plugin, subject, PLAN_UNINSTALL, input, useCallback((answer: Value) => uninstallPlanOf(answer, release), [release]));
  const { standing, ...own } = useReview({ plugin, planning, subject, facts, run, reach, clock, openRun: act.openRun, input, timeout: limitIn(params), about: `${release.namespace}/${release.name}` });
  const asked = textOf(planning.plan, params), chosen = useKept(asked?.chosen), before = useStored(plugin, subject, release, asked?.before, chosen, true);
  const affected = useAffected(plugin, subject, planning.plan?.id);
  if (!facts) return missing;
  return <UninstallReview facts={facts} options={options} standing={standing} affected={affected} asked={asked} texts={{ before }} act={{
    ...act, ...own, change: next => { act.setParams(optionParams({ ...options, ...next })); },
    openText: (object, hook) => { act.setParams({ sheet: 'manifest', object, hook: hook ? '1' : undefined }); },
  }} />;
}

/** The log that was kept of a Pod that is gone, or of another one that failed in the same way. */
function Kept({ plugin, record, question: { run, object, pod }, read, draw }: { readonly plugin: string; readonly record: Subject | undefined; readonly question: PodQuestion; readonly read: Evidence; readonly draw: (evidence: Evidence) => ReactNode }) {
  const logs = useKeptLogs(plugin, record, run), log = logs?.find(({ uid }) => uid === pod.uid) ?? logs?.find(one => one.object === object && one.reason === pod.reason);
  const kept = useMemo(() => log && { at: log.at, pod: log.pod, container: log.container, feed: log.lines.length ? feedOf(log.lines) : undefined }, [log]);
  return draw({ ...read, state: 'gone', kept });
}

export function Rollout({ PodEvidence, ...props }: ReleaseProps & { readonly PodEvidence: PodReader }) {
  const { objectTarget, context: { openPage, setParams, panel, stopRun, route: { connection: where } } } = props;
  const { plugin, params, release, act, missing, facts: read, connection, run, record, subject, reading, now, id } = useChange(props, true, false);
  // What this page saw step by step stays when a later answer knows less.
  const [last, setLast] = useState<{ readonly run: LiveRun; readonly record: Subject | undefined }>(), seen = last?.run;
  if (run?.source === 'live' && run !== seen) setLast({ run, record });
  // While nothing is read, as after the end of the login, the run that was seen can go on, and is there to be stopped.
  const going = run?.source === 'live' ? run : run ? undefined : seen;
  const about = going && `stop ${going.id}`, sent = useSent(about), started = useSent(going?.plan);
  // What it was started with names it best: after another connect the same release has another address in the host. The release alone names whichever run it has, so that is only for one that is being followed.
  const target = started?.state === 'over' && started.outcome.status === 'ok' && started.outcome.run ? started.outcome.run : reading.state === 'live' && run?.source === 'live' && subject && { reference: subject.record.reference };
  const replaced = params.plan !== undefined && run?.source === 'live' && run.plan !== params.plan;
  // The plugin forgets its runs when it is started again. The address is what is left of this one then.
  const kept = pastIn(params), live = run?.source === 'live' && !replaced ? run : undefined, past = live && read ? pastOf(live, read.revisions.items) : undefined;
  // Until the record of a newer run is read, the address says nothing rather than something of the run before it.
  const other = live && kept && (kept.revision !== live.result || kept.operation !== live.operation) ? noPast : undefined, own = past ? pastParams(past) : other, noted = own && written({ ...params, ...own });
  const note = useRef(setParams), asked = noted && JSON.stringify(noted) !== JSON.stringify(written({ ...params })) ? JSON.stringify(noted) : undefined;
  useEffect(() => { note.current = setParams; });
  useEffect(() => { if (asked) note.current(JSON.parse(asked) as Record<string, string>); }, [asked]);
  const done = run?.source === 'live' && run.state === 'succeeded';
  useEffect(() => { if (done) dropDraft(where, release); }, [done, where, release]);
  // An uninstall takes the release away in the middle of a run. What the run did stays to be read.
  // The visual of the record goes with the record. The run says how its chart looks since it started, and that is followed from the start, so that nothing is drawn in between.
  const look = (run?.source === 'live' ? run : seen)?.look, told = useChartVisual(lookOf(look?.name, look));
  const facts = read ?? (run?.source === 'live' || seen ? { release, connection, visual: told } : undefined);
  const { ask, dialog } = useUninstall(props);
  if (!facts) return missing;
  const home = homeOf(facts.release);
  const again = ({ plan, operation, options }: LiveRun) => {
    const with_ = { ...optionParams(options), step: 'values', gone: typedGone(plan) ? '1' : undefined };
    openPage?.(operation === 'install' ? { page: options.copyOf ? COPY_PAGE : INSTALL_PAGE, params: written({ ...with_, namespace: release.namespace, again: release.name, ...(options.copyOf ? copyParams(options.copyOf) : {}) }) } : { page: UPGRADE_PAGE, params: written({ ...with_, ...release, again: '1' }) });
  };
  // Of a run that this page saw, Pods that still move say nothing: it is known not to run any more.
  const quiet = kept && read?.pending?.quietAt && Date.parse(now) >= Date.parse(read.pending.quietAt);
  return <><RunView facts={facts} run={{ run, past: kept, seen, sent, now, lost: reading.state === 'lost' ? reading : undefined, denied: reading.state === 'denied', reading: reading.state === 'reading', replaced }} act={{
    ...act, again, uninstall: () => { ask(release); }, recover: act.recover ?? (quiet && run?.source === 'storage' ? () => { openPage?.({ page: RECOVERY_PAGE, params: release }); } : undefined),
    compare: (from, to) => { openPage?.({ page: RELEASE_PAGE, params: { ...release, tab: 'history', to: rev(to), from: rev(from) } }); },
    stop: () => { if (last?.record && about && going) send(plugin, last.record, about, { action: STOP, input: jsonToValue({ run: going.id }) }); },
    stopInHost: stopRun && target && about ? none => { stopInHost(about, () => stopRun(target), none); } : undefined,
    evidence: (question, draw) => { const { namespace, pod, previous, once, quiet, went } = question; return <PodEvidence key={pod.uid} quiet={quiet} plugin={plugin} connection={id} scope={connection.label} panel={panel} namespace={namespace} name={pod.name} uid={pod.uid} container={pod.container} previous={previous} once={once}
      draw={({ warnings, eventsDenied, ...rest }) => { const read: Evidence = { ...rest, events: warnings, denied: eventsDenied ? 'events' : undefined }; return !quiet && (went || read.state === 'gone') ? <Kept plugin={plugin} record={record} question={question} read={read} draw={draw} /> : draw(read); }} />; },
    openObject: object => { const ref = refIn(object), target = ref && objectTarget({ ...ref, namespace: ref.namespace ?? home }); return openable(target) && openPage ? () => { openPage(target!); } : undefined; },
  }} />{dialog}</>;
}

export function RecoveryReview(props: ReleaseProps) {
  const { plugin, release, act, missing, facts, subject, reach, now: clock, run } = useChange(props);
  const storage = facts && storageIn(facts);
  const input = useMemo(() => storage && { storage }, [storage]), planning = usePlan(plugin, subject, PLAN_RECOVERY, input, useCallback((answer: Value) => recoveryPlanOf(answer, release), [release]));
  const { plan, execute } = planning, sent = useSent(plan?.id);
  const now = useNow(clock, sent?.state === 'over' && sent.outcome.status === 'denied'), moved = useMoved(facts, plan, plan?.record), news = useNews(planning.making ? undefined : plan, `${release.namespace}/${release.name}`, input, movedRecord);
  useFresh(planning, moved, now, sent !== undefined || awayFor(reach, facts) !== undefined);
  const { ask, dialog } = useUninstall(props);
  if (!facts) return missing;
  return <><Recovery facts={facts} standing={{ ...planning, sent, run, moved, news, away: awayFor(reach, facts), now }} act={{ ...act, uninstall: () => { ask(release); }, openRun: () => { act.openRun(); }, start: () => { if (subject && plan && execute) send(plugin, subject, plan.id, execute); } }} />{dialog}</>;
}
