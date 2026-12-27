import { LoadingBody, Stack, ViewFrame } from '@omniviewdev/kit';
import type { Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { limitIn, newTextOf, optionParams, optionsIn, storageIn, textOf, useChange, useReview } from './change';
import { mayAsk } from './charts/pressed';
import { withPicked } from './charts/model';
import { draftOf, dropDraft, keepDraft } from './drafts';
import { usePlan } from './operate';
import { PLAN_UPGRADE, upgradePlanOf } from './operations';
import { chartIn } from './fleet/links';
import { useOwnHolds } from './fleet/ownNewer';
import type { ReleaseProps } from './pages';
import { knownIn, useSources } from './sources';
import { useKept, useStored } from './useRelease';
import { useValueHelp } from './valueHelp';
import { ChartStep } from './views/chart';
import { lacking, placeOf, type Choice } from './views/choice';
import type { Params, ReleaseFacts } from './views/facts';
import { isActive, stopOf, type Strategy } from './views/operations';
import { ChangeHeader, PlanNotices } from './views/planned';
import { cannotUpgrade } from './views/standing';
import { useAffected } from './useAffected';
import { UpgradeReview } from './views/upgrade';
import { ValuesStep } from './views/values';
import styles from './views/views.module.css';
import { rev } from './views/words';
import { goesOn, namingLogin, nothingChosen, sourceOf, useWizard, versionIn, waysBack } from './wizard';

/** The revision that an upgrade starts from: the deployed one, and without one the newest. */
const baseOf = ({ deployed, head }: ReleaseFacts) => deployed ?? head;

export function Upgrade(props: ReleaseProps) {
  const { plugin, params, release, act, missing, facts, subject, reach, now: clock, run, id } = useChange(props);
  const { connection: where } = props.context.route, anew = !params.again;
  const [draft] = useState(() => anew ? undefined : draftOf(where, release));
  useEffect(() => { if (anew) dropDraft(where, release); }, [anew, where, release]);
  const [picked, pick] = useState<Partial<Choice>>({}), [strategy, choose] = useState<Strategy>(draft?.strategy ?? 'resetThenReuse');
  const base = facts && baseOf(facts), never = facts && cannotUpgrade(facts.head);
  const choice = withPicked(draft?.choice ?? { ...nothingChosen, source: 'release', chart: base?.chart ?? '', ...chartIn(params) }, picked);
  const sources = useSources(plugin, choice.source === 'repository' ? id : undefined, choice);
  const lacks = never ?? lacking(choice) ?? (sources.changed ? 'Source changed' : sources.removed ? 'Choose a repository' : undefined);
  const [named] = useState(() => mayAsk(choice));
  const { step, open, chosen, waits, text, write, checked, blocked, discard, check, guard, line, unkept, question } = useWizard({ noun: 'upgrade', icon: 'arrow-up', params, setParams: props.context.setParams, choice, lacks, draft, given: named, known: facts ? knownIn(choice, sources) : 'reading' });
  const help = useValueHelp(plugin, id, step === 'chart' ? undefined : chosen, release.namespace);

  const options = optionsIn(params, 'upgrade'), { wait, onFailure } = options, storage = facts && storageIn(facts);
  const input = useMemo(() => storage && chosen ? { ...sourceOf(chosen), values: checked, strategy, wait, onFailure, storage } : undefined, [storage, chosen, checked, strategy, wait, onFailure]);
  const version = versionIn(chosen);
  const planning = namingLogin(usePlan(plugin, subject, PLAN_UPGRADE, input, useCallback((answer: Value) => upgradePlanOf(answer, release, version), [release, version])), chosen);
  const { plan, refused, making } = planning;
  const { standing, ...own } = useReview({ plugin, planning, subject, facts, run, reach, clock, openRun: act.openRun, input, timeout: limitIn(params), noted: params.note ?? '', about: step === 'review' ? `${release.namespace}/${release.name}` : undefined, follows: goesOn });
  const made = newTextOf(plan, params), asked = made?.asked ?? textOf(plan, params), object = useKept(asked?.chosen), before = useStored(plugin, subject, release, asked?.before, object, true);
  const affected = useAffected(plugin, subject, plan?.id);
  const held = useOwnHolds(plugin, id).holdLine({ ...release, chart: base?.chart, version: base?.version, revision: base?.number ?? 0, status: base?.status ?? 'Unknown state', firstDeployed: facts?.record.firstDeployed });
  if (!facts || !base) return missing;
  if (waits) return <LoadingBody label="Chart" columns={2} />;

  const guarded = guard(standing.sent?.state === 'over' && standing.sent.outcome.status === 'ok'), change = (next: Params) => { act.setParams(next); };
  const start = () => { if (chosen && plan) keepDraft(where, release, { plan: plan.id, choice: chosen, text: checked, strategy }); own.start(); };
  const ways = { ...act, ...own, start, openReleases: guarded(act.openReleases), openRelease: guarded(act.openRelease), openRun: guarded(own.openRun), recover: act.recover && guarded(act.recover) };
  const { fix, instead } = waysBack(planning, sources, open);
  if (step === 'review') return <>
    <UpgradeReview facts={facts} last={facts.deployed?.number} options={options} standing={standing} affected={affected} steps={line} instead={instead} fix={fix} asked={asked} texts={{ before, after: made?.after }} act={{
      ...ways, change: next => { change(optionParams({ ...options, ...next })); }, openText: (object, hook) => { change({ sheet: 'manifest', object, hook: hook ? '1' : undefined }); },
    }} />
    {question}
  </>;
  const stop = step === 'values' ? stopOf(standing) : undefined, place = step === 'values' && chosen ? placeOf(chosen, sources.repositories.state === 'ready' ? sources.repositories.items : []) : undefined;
  return <>
    <ViewFrame label={`Upgrade ${release.name}: ${step}`} resetKey={step} header={<><ChangeHeader title={`Upgrade ${release.name}`} crumb="Upgrade" icon="arrow-up" facts={facts} act={ways}
      state={never ? { role: 'attention', label: 'Cannot upgrade' } : step === 'values' && making ? { role: 'progress', label: 'Checking', motion: 'auto' } : stop && plan && text === checked && stop.face?.role === 'attention' ? stop.face : { role: 'stopped', label: 'Draft' }}
      lines={[{ text: plan && step === 'values' && plan.chart ? `${plan.chart.name} ${plan.chart.version}` : `${base.chart ?? 'Chart'} ${base.version ?? ''}`.trim() }, ...(place ? [{ text: place, icon: 'database' as const }] : []), { text: rev(base.number) }, ...(held ? [{ text: held, icon: 'pin' as const }] : [])]}
      primary={step === 'chart' ? { id: 'next', label: 'Values', icon: 'arrow-right', disabledReason: lacks, onSelect: () => { open('values'); } } : { id: 'next', label: 'Review', icon: 'arrow-right', disabledReason: blocked, onSelect: () => { open('review'); } }}
      secondary={step === 'values' && text ? [{ id: 'discard', label: 'Discard', icon: 'rotate-ccw', onSelect: discard }] : undefined} />{line}</>}>
      <div className={styles.change}><Stack gap={16}>{unkept}{step === 'chart' ? <ChartStep now={facts.now} base={base} choice={choice} change={next => { pick(last => ({ ...last, ...next })); }} {...sources} />
        : <>
          {/* Another run is told in the review. What a plan says of another text than the one on screen helps nobody. What it refuses in the text stands under the text. */}
          {!isActive(run) && (refused !== undefined || checked === text) && <PlanNotices noun="upgrade" facts={facts} act={ways} standing={standing} instead={instead} told={['values']} />}
          <ValuesStep release={release} base={{ revision: base, stored: chosen?.source === 'release', strategy, choose }} standing={planning} text={text} write={write} current={checked === text} check={() => { check(planning.again); }} next={() => { open('review'); }} help={help} />
        </>}</Stack></div>
    </ViewFrame>
    {question}
  </>;
}
