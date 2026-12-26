import { Badge, Button, ConfirmDialog, EmptyState, Field, Icon, IconButton, ListRows, LoadingBody, Notice, NumberInput, SectionCard, SegmentedControl, Select, Sheet, Stack, Text, ViewFrame, type SelectOption } from '@omniviewdev/kit';
import { useMemo, useState, type ReactNode } from 'react';

import { Affected } from './affected';
import type { Affected as Affecting } from './affecting';
import { Changes } from './changing';
import type { AskedText } from './compared';
import type { ChangeFacts, Known } from './facts';
import { ManifestSheet, type Texts } from './manifest';
import { titleOf } from './objects';
import { aboutOf, acceptedIn, blockers, capital, isActive, isUsed, leftIn, LOSS, lossIn, movedBetween, revStep, some, stopOf, titleIn, undoOf, waitWords, type ChangePlan, type Check, type Loss, type Operation, type Options, type PlannedHook, type RollbackPlan, type Standing } from './operations';
import { ChangeHeader, ChecksCard, PlanNotices, type ChangeAct } from './planned';
import { Reach, reachIndex } from './reach';
import { chartLine } from './standing';
import styles from './views.module.css';
import { rev } from './words';

/** A change that deletes stands among the header's dangerous commands. */
const deletes = (noun: Operation) => noun === 'uninstall';
/** The words of a review that differ between the changes. */
type Words = { readonly noun: Operation; readonly title: string; readonly crumb: string; readonly icon: 'undo' | 'arrow-up' | 'plus' | 'trash'; readonly start: string };

// ---- Hooks and options ----

function Hooks({ plan, act, loss }: { readonly plan: ChangePlan; readonly act: ReviewAct; readonly loss: Loss | undefined }) {
  const { hooks, operation } = plan, later = 'fallback' in plan ? plan.fallback?.hooks ?? [] : [], reach = reachIndex(plan.operation === 'uninstall' ? undefined : plan.reach);
  if (!hooks.length && !later.length) return null;
  const when = (event: string) => event.startsWith('pre-') ? 'Before' : event.startsWith('post-') ? 'After' : event;
  const row = (hook: PlannedHook, undoing: boolean) => ({ id: `${undoing}:${hook.event}:${hook.id}`, icon: loss?.objects.includes(hook.id) && !undoing ? <Badge status="error" label={loss.sure ? 'Deletes data' : 'May delete data'} focusable={false} /> : <Icon name="workflow" />, title: titleOf(hook.ref),
    meta: [undoing ? `On ${undoOf(operation)}` : when(hook.event), operation !== 'install' && hook.versus === 'new' && 'New', hook.versus === 'changed' && 'Changed', hook.exists && 'Replaces'].filter(Boolean).join(' · '),
    aside: !undoing && <>{reach.of(hook.id) && <Reach reach={reach.of(hook.id)!} grown={operation !== 'install' && hook.versus !== 'new'} />}{(hook.text !== undefined || (hook.ref.version && (operation === 'rollback' || hook.versus === 'changed' || hook.versus === 'same'))) && <IconButton icon="file-diff" size="row" label={`${hook.text === undefined ? 'Stored' : 'Planned'} text of ${titleOf(hook.ref)}`} onClick={() => { act.openText(hook.id, true); }} />}</> });
  return <SectionCard title="Hooks" count={hooks.length + later.length}><ListRows label="Hooks" rows={[...hooks.map(hook => row(hook, false)), ...later.map(hook => row(hook, true))]} /></SectionCard>;
}

function OptionsCard({ options, failures, change, children }: { readonly options: Options; /** Absent for a change that waits for one thing alone, and that nothing takes back. */ readonly failures: readonly SelectOption[] | undefined; readonly change: (next: Partial<Options>) => void; readonly children?: ReactNode }) {
  // A limit of the plan that is no whole number of minutes stands in seconds, and is right as it came.
  const size = options.timeout % 60 ? 1 : 60, given = String(options.timeout / size), least = 60 / size, most = 3600 / size;
  const [typed, setTyped] = useState(given);
  const valid = typed === given || /^\d+$/.test(typed) && Number(typed) >= least && Number(typed) <= most;
  const commit = () => { if (valid && typed !== given) change({ timeout: Number(typed) * size }); };
  const limit = <Field label="Timeout" layout="stacked" info="For each hook and for the wait" message={valid ? undefined : { kind: 'error', text: `${least} to ${most}` }}>
    <NumberInput value={typed} min={Math.min(least, options.timeout / size)} max={most} unit={size === 1 ? 's' : 'min'} invalid={!valid} onValueChange={setTyped} onCommit={commit} onBlur={commit} /></Field>;
  return <SectionCard title="Options" pad>
    <Stack gap={12}>
      {!failures ? limit : <><div className={styles.policy}>
        <Field label="Wait for" layout="stacked"><Select width="fill" value={options.wait} onValueChange={wait => { change({ wait: wait as Options['wait'] }); }} options={Object.entries(waitWords).map(([value, label]) => ({ value, label }))} /></Field>
        {limit}
      </div>
      <Field label="On failure" layout="stacked"><Select width="fill" value={options.onFailure} onValueChange={value => { change({ onFailure: value as Options['onFailure'] }); }} options={failures} /></Field></>}
      {children}
    </Stack>
  </SectionCard>;
}

// ---- The page ----

export type ReviewAct = ChangeAct & {
  /** A person accepts this loss of data. It makes another plan, and holds for that one alone. */
  readonly accept: (loss: Loss) => void;
  /** The same for a check that names its own risk. */
  readonly lift: (check: Check) => void;
  /** Takes one yes back, and leaves the others. Without a check it is the one to the loss of data. */
  readonly withdraw: (check?: Check) => void;
  readonly change: (next: Partial<Options>) => void;
  /** Shows the stored text of an object in the newest and in the target revision, or that of a hook. */
  readonly openText: (id: string, hook?: boolean) => void;
};
export type ReviewProps<T> = {
  readonly facts: ChangeFacts; readonly options: Options; readonly standing: Standing<T>; readonly act: ReviewAct;
  readonly asked?: AskedText | undefined; readonly texts?: Texts | undefined;
  /** The other view of the plan. It is asked for when a person opens it. */
  readonly affected?: AffectedView | undefined;
};
export type AffectedView = { readonly open: boolean; readonly show: (open: boolean) => void; readonly answer: { readonly state: 'reading' } | Known<Affecting> };
type FrameProps = ReviewProps<ChangePlan> & {
  readonly words: Words;
  /** What a person can choose for a failure. */
  readonly failures?: readonly SelectOption[] | undefined;
  /** No object changes, and there is nothing to choose. */
  readonly bare?: boolean | undefined;
  /** The charts of the header: from which one to which one. */
  readonly charts?: string | undefined;
  /** The steps before the review, where it has some. */
  readonly steps?: ReactNode;
  /** What stands after what changes. */
  readonly children?: ReactNode;
  readonly instead?: ReactNode;
  /** The way to where a check that blocks can be solved. Without one the plan is made again. */
  readonly fix?: ((id: string) => ReactNode) | undefined;
  readonly about?: ((id: string) => string | undefined) | undefined;
  /** What a person can choose besides. */
  readonly more?: ReactNode;
};
/** What follows from a yes to a check. */
const consequences: Readonly<Record<string, string>> = {
  hookObjects: 'Helm deletes them before the hook runs', otherStore: 'The other store can hold a release of this name', manager: 'Flux or Argo CD can undo this change',
  unmarked: 'Change objects that are not marked as part of this release',
};
/** Warnings that the page draws elsewhere: in the changes, at the chart, among the hooks and definitions, in the options, or as the loss that a person accepts. */
const drawn = new Set(['crds', 'definitions', 'definitionsSkipped', 'definitionsDiffer', 'clusterWide', 'wideRights', 'otherNamespaces', 'notJudged', 'notOurs', 'stays', 'hooksSkipped', 'hookObjects', 'hooks', 'noWait', LOSS, 'rollbackDeletesData', 'uninstallDeletesData', 'renders', 'deprecated', 'downgrade', 'otherChart']);
/** The review of a change that makes a new revision: what stops it, what it does, what happens if it fails, and one way to start it. */
export function ChangeReview({ facts, options, standing, act, asked, texts = {}, words, failures, bare = false, charts, steps, children, instead, fix, about, more, affected }: FrameProps) {
  const { plan, run, before, making, sent } = standing;
  const { noun, title } = words;
  const { release } = facts;
  const [asking, ask] = useState<string>();
  // Accepting helps only when nothing else is in the way.
  const loss = useMemo(() => plan && lossIn(plan), [plan]), lost = loss?.objects.map(titleIn) ?? [], later = [...new Set([...loss?.later.map(titleIn) ?? [], ...(plan && 'fallback' in plan && loss && !loss.sure ? plan.fallback?.open.map(name => name.replace('/', ' ')) ?? [] : [])])].filter(name => !lost.includes(name)), [first] = plan ? blockers(plan.checks) : [], unaccepted = first?.id === LOSS && !making;
  const settled = !making && !standing.moved && !isUsed(sent), accepted = plan?.options.deletesData && loss && settled;
  const lifted = plan ? acceptedIn(plan) : [], risk = first?.accept && !making ? first : undefined;
  const named = [...lost, ...later], undo = undoOf(noun), what = capital(later.length ? lost.length && noun !== undo ? `${noun} or ${undo}` : undo : noun);
  const losing = loss && `${what} ${loss.sure ? 'deletes' : 'may delete'} ${some(named, 1) || 'data'}`;
  const policy = plan && !making ? plan.options : options;
  const stop = stopOf(standing), mine = run?.source === 'live' && plan !== undefined && run.plan === plan.id;
  const other = !mine && isActive(run);
  const pending = plan?.checks.some(({ id, state }) => id === 'pending' && state === 'fail');
  const start = { id: 'start', label: words.start, icon: words.icon, disabledReason: mine ? 'Plan already used' : other ? 'Another run in progress' : stop?.reason, onSelect: act.start } as const;
  const openRun = <Button size="compact" icon="activity" onClick={act.openRun}>Open run</Button>;
  return <>
    <ViewFrame label={title} header={<><ChangeHeader title={title} crumb={words.crumb} icon={words.icon} facts={facts} act={act} {...(deletes(noun) ? { danger: start } : { primary: start })}
      state={mine ? { role: 'info', label: 'Started' } : other ? { role: 'attention', label: 'Blocked' } : stop?.face ?? { role: 'info', label: 'Ready' }}
      lines={[...(charts ? [{ text: charts }] : []), ...(plan ? [{ text: revStep(plan.from?.revision, plan.result) }] : facts.head ? [{ text: rev(facts.head.number) }] : [])]} />{steps}</>}>
      <div className={styles.change}><Stack gap={16}>
        {mine ? <Notice tone="info" live="status" title={run.state === 'unknown' ? 'Result unknown' : isActive(run) ? 'Run in progress' : 'Run ended'} actions={openRun} />
          : other ? <Notice tone="warning" live="status" title="Another run in progress" actions={openRun} />
          : <PlanNotices noun={noun} facts={facts} act={act} standing={standing} moved={before && plan && movedBetween(before, plan)} instead={instead} loss={losing} about={about}>
            {pending && act.recover ? <Button size="compact" onClick={act.recover}>Review recovery…</Button> : unaccepted ? <Button size="compact" tone="danger" onClick={() => { ask(plan?.id); }}>Accept data loss…</Button> : risk ? <Button size="compact" tone="danger" onClick={() => { ask(plan?.id); }}>Accept risk…</Button> : first && fix?.(first.id)}</PlanNotices>}
        {accepted && !mine && !other && <Notice tone="warning" live="status" title={`Data loss accepted${named.length ? `: ${some(named, 2)}` : ''}`} actions={<Button size="compact" onClick={() => { act.withdraw(); }}>Undo</Button>} />}
        {settled && !mine && !other && lifted.map(check => <Notice key={check.id} tone="warning" live="status" title={`${check.title} accepted${check.objects.length ? `: ${aboutOf(check)!}` : ''}`} description={check.text} actions={<Button size="compact" onClick={() => { act.withdraw(check); }}>Undo</Button>} />)}
        {plan && !bare && affected && <Stack direction="row"><SegmentedControl label="View" value={affected.open ? 'affected' : 'changes'} onValueChange={next => { affected.show(next === 'affected'); }} options={[{ value: 'changes', label: 'Changes', icon: 'file-diff' }, { value: 'affected', label: 'Affected', icon: 'waypoints' }]} /></Stack>}
        <div className={styles.review} aria-busy={making || undefined}>
          <div className={styles.column}>
            {plan ? affected?.open && !bare ? <Affected plan={plan} facts={facts} answer={affected.answer} /> : <>{!bare && <Changes plan={plan} noun={noun} connection={facts.connection} loss={loss} openText={act.openText} />}<Hooks plan={plan} act={act} loss={loss} />{children}</> : !standing.refused && <LoadingBody label="Plan" columns={3} />}
          </div>
          <div className={styles.column}>
            {!bare && <OptionsCard key={policy.timeout} options={policy} failures={failures} change={act.change}>{more}</OptionsCard>}
            {/* The signature is a mark of the chart, and what the notice says is not said twice. */}
            {plan && <ChecksCard checks={plan.checks.filter(check => check.id !== 'signature' && check.id !== first?.id && !lifted.includes(check))} warnings={plan.warnings.filter(({ id }) => !drawn.has(id))} about={about} />}
          </div>
        </div>
      </Stack></div>
    </ViewFrame>
    {/* The yes is for the plan on screen. When another one takes its place, the question goes away with it. */}
    {asking !== undefined && asking === plan?.id && unaccepted && loss && <ConfirmDialog title="Accept data loss" icon="trash" tone="danger" confirmLabel="Accept" subject={{ name: release.name, kind: 'Helm release', meta: `${facts.connection.label} / ${release.namespace}` }}
      message={loss.sure ? 'Deleted data cannot be restored' : 'May delete more than is listed, and data cannot be restored'} onCancel={() => { ask(undefined); }} onConfirm={() => { ask(undefined); act.accept(loss); }}
      details={<ListRows label="Data that is lost" rows={[...lost.map(name => ({ id: name, title: name, icon: <Icon name="trash" /> })), ...later.map(name => ({ id: `later:${name}`, title: name, meta: `On ${undo}`, icon: <Icon name="trash" /> }))]} />} />}
    {asking !== undefined && asking === plan?.id && risk && <ConfirmDialog title="Accept risk" icon="shield" tone="danger" confirmLabel="Accept" subject={{ name: release.name, kind: 'Helm release', meta: `${facts.connection.label} / ${release.namespace}` }}
      message={consequences[risk.id] ?? risk.title} onCancel={() => { ask(undefined); }} onConfirm={() => { ask(undefined); act.lift(risk); }}
      details={risk.objects.length > 0 && <ListRows label={risk.title} rows={risk.objects.map(id => ({ id, title: titleIn(id) }))} />} />}
    {asked && <Sheet title={asked.planned ? 'Planned manifest' : 'Stored manifest'} meta={`${release.namespace} / ${release.name} · ${[asked.before, asked.after].filter(side => side !== undefined).map(rev).join(' → ')}`} onClose={() => { act.setParams({ sheet: undefined, object: undefined, hook: undefined }); }}>
      <ManifestSheet asked={asked} texts={texts} act={act} />
    </Sheet>}
  </>;
}
/** The review of a rollback. */
export function Review({ to, ...given }: ReviewProps<RollbackPlan> & { readonly to: number }) {
  const { facts: { release }, standing: { plan } } = given;
  const [older, newer] = plan ? [plan.head, plan.target].map(mark => chartLine({ ...mark, number: mark.revision, change: { state: 'absent' } })) : [];
  const stays = plan ? leftIn(plan) : [];
  return <ChangeReview {...given} charts={older && newer && older !== newer ? `${older} → ${newer}` : older} words={{ noun: 'rollback', title: `Roll back ${release.name} to ${rev(to)}`, crumb: 'Rollback', icon: 'undo', start: 'Roll back…' }}
    failures={[{ value: 'leave', label: 'Keep as is' }, { value: 'removeCreated', label: 'Delete created objects' }]}>
    {plan && stays.length > 0 && <SectionCard title="Not rolled back" count={stays.length + plan.moreLeft}><ListRows label="Not rolled back" rows={[...stays.map((item, index) => ({ id: `${index}`, ...item })), ...(plan.moreLeft ? [{ id: 'more', title: <Text tone="muted">{`+${plan.moreLeft} more`}</Text> }] : [])]} /></SectionCard>}
  </ChangeReview>;
}
/** The address names no revision to go back to. */
export const NoTarget = ({ openHistory }: { readonly openHistory: () => void }) => <div className={styles.message}>
  <EmptyState icon="undo" title="No revision chosen" action={{ label: 'Open history', onSelect: openHistory }} /></div>;
