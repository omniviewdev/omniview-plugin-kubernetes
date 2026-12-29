import { Badge, Button, EmptyState, Field, IconButton, ListRows, LoadingBody, Notice, NumberInput, SectionCard, SegmentedControl, Select, Sheet, Stack, Text, TextInput, ViewFrame, type SelectOption } from '@omniviewdev/kit';
import { useMemo, type ReactNode } from 'react';

import { useBegun } from '../press';
import { Affected } from './affected';
import type { Affected as Affecting } from './affecting';
import { Changes } from './changing';
import type { AskedText } from './compared';
import type { ChangeFacts, Connection, Known, ReleaseName } from './facts';
import { ManifestSheet, type Texts } from './manifest';
import { titleOf } from './objects';
import { acceptedIn, blockers, capital, emptyLine, isActive, isSecretName, leftBy, leftIn, LOSS, lossIn, newIn, NOTE_LIMIT, revStep, some, stopOf, titleIn, undoOf, waitWords, type ChangePlan, type Loss, type Operation, type Options, type PlannedHook, type RollbackPlan, type Standing } from './operations';
import { ChangeHeader, ChecksCard, PlanNotices, RoomCard, startOn, type ChangeAct } from './planned';
import { Reach, reachIndex } from './reach';
import { chartLine } from './standing';
import { isTick, Ticks, type TickAct } from './ticks';
import { useTypedName } from './typed';
import { Ref, type LinkOf } from './refs';
import styles from './views.module.css';
import { rev } from './words';

/** A change that deletes stands among the header's dangerous commands. */
const deletes = (noun: Operation) => noun === 'uninstall';
/** The words of a review that differ between the changes. */
type Words = { readonly noun: Operation; readonly title: string; readonly crumb: string; readonly icon: 'undo' | 'arrow-up' | 'plus' | 'copy' | 'trash'; readonly start: string; /** The step in the header, and over the changes, where these are not from one revision to the next. */ readonly step?: string; readonly between?: string };

// ---- Hooks and options ----

function Hooks({ plan, connection, home, act, loss }: { readonly connection: Connection; readonly home: ReleaseName; readonly plan: ChangePlan; readonly act: ReviewAct; readonly loss: Loss | undefined }) {
  const { hooks, operation } = plan, later = 'fallback' in plan ? plan.fallback?.hooks ?? [] : [], reach = reachIndex(plan.operation === 'uninstall' ? undefined : plan.reach);
  if (!hooks.length && !later.length) return null;
  const when = (event: string) => event.startsWith('pre-') ? 'Before' : event.startsWith('post-') ? 'After' : event;
  const row = (hook: PlannedHook, undoing: boolean) => ({ id: `${undoing}:${hook.event}:${hook.id}`, icon: loss?.objects.includes(hook.id) && !undoing ? <Badge status="error" label={loss.sure ? 'Deletes data' : 'May delete data'} focusable={false} /> : undefined, title: <Ref connection={connection} of={hook.ref} to={hook.exists ? act.linkOf?.(hook.id) : undefined} home={home} />,
    meta: [undoing ? `On ${undoOf(operation)}` : when(hook.event), operation !== 'install' && hook.versus === 'new' && 'New', hook.versus === 'changed' && 'Changed', hook.exists && 'Replaces'].filter(Boolean).join(' · '),
    aside: !undoing && <>{reach.of(hook.id) && <Reach reach={reach.of(hook.id)!} grown={operation !== 'install' && hook.versus !== 'new'} />}{(hook.text !== undefined || (hook.ref.version && (operation === 'rollback' || hook.versus === 'changed' || hook.versus === 'same'))) && <IconButton icon="file-diff" size="row" label={`${hook.text === undefined ? 'Stored' : 'Planned'} text of ${titleOf(hook.ref)}`} onClick={() => { act.openText(hook.id, true); }} />}</> });
  return <SectionCard title="Hooks" count={hooks.length + later.length}><ListRows label="Hooks" rows={[...hooks.map(hook => row(hook, false)), ...later.map(hook => row(hook, true))]} /></SectionCard>;
}

function OptionsCard({ options, note, limit: { text, type, unit, least, most, seconds }, failures, change, children }: { readonly note: NoteField | undefined; readonly limit: LimitField; readonly options: Options; /** Absent for a change that waits for one thing alone, and that nothing takes back. */ readonly failures: readonly SelectOption[] | undefined; readonly change: (next: Partial<Options>) => void; readonly children?: ReactNode }) {
  const commit = () => { if (seconds !== undefined && seconds !== options.timeout) change({ timeout: seconds }); };
  const write = () => { if (note && note.line !== (options.note ?? '')) change({ note: note.line }); };
  const limit = <Field label="Timeout" layout="stacked" info="For each hook and for the wait" message={seconds === undefined ? { kind: 'error', text: `${least} to ${most}` } : undefined}>
    <NumberInput value={text} min={least} max={most} unit={unit} invalid={seconds === undefined} onValueChange={type} onCommit={commit} onBlur={commit} /></Field>;
  return <SectionCard title="Options" pad>
    <Stack gap={12}>
      {!failures ? limit : <><div className={styles.policy}>
        <Field label="Wait for" layout="stacked"><Select width="fill" value={options.wait} onValueChange={wait => { change({ wait: wait as Options['wait'] }); }} options={Object.entries(waitWords).map(([value, label]) => ({ value, label }))} /></Field>
        {limit}
      </div>
      <Field label="On failure" layout="stacked"><Select width="fill" value={options.onFailure} onValueChange={value => { change({ onFailure: value as Options['onFailure'] }); }} options={failures} /></Field>
      {note && <Field label="Note" layout="stacked" info="Stored in the release, for everybody who can read it"><TextInput width="fill" value={note.text} maxLength={NOTE_LIMIT} onValueChange={note.type} onCommit={write} onBlur={write} /></Field>}</>}
      {children}
    </Stack>
  </SectionCard>;
}

// ---- The page ----

/** The note as a person types it. `line`: what of it is stored. */
type NoteField = { readonly text: string; readonly line: string; readonly type: (next: string) => void };
/** The limit of each wait as a person types it. `seconds`: what is sent, and undefined while the text is wrong. */
type LimitField = { readonly text: string; readonly type: (next: string) => void; readonly unit: 's' | 'min'; readonly least: number; readonly most: number; readonly seconds: number | undefined };
export type ReviewAct = ChangeAct & TickAct & {
  readonly limit: LimitField;
  /** Absent for a change that takes none. */
  readonly note?: NoteField | undefined;
  readonly change: (next: Partial<Options>) => void;
  /** Shows the stored text of an object in the newest and in the target revision, or that of a hook. */
  readonly openText: (id: string, hook?: boolean) => void;
  readonly openObject?: ((id: string) => (() => void) | undefined) | undefined;
  readonly linkOf?: LinkOf | undefined;
};
export type ReviewProps<T> = {
  readonly facts: ChangeFacts; readonly options: Options; readonly standing: Standing<T>; readonly act: ReviewAct;
  /** Tells its tab from another of the same title. */
  readonly qualifier?: string | undefined;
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
/** Warnings that the page draws elsewhere: in the changes, at the chart, among the hooks and definitions, in the options, or as the loss that a person accepts. */
const drawn = new Set(['crds', 'definitions', 'definitionsSkipped', 'definitionsDiffer', 'clusterWide', 'wideRights', 'otherNamespaces', 'notJudged', 'notOurs', 'stays', 'hooksSkipped', 'hookObjects', 'hooks', 'noWait', LOSS, 'rollbackDeletesData', 'uninstallDeletesData', 'renders', 'deprecated', 'downgrade', 'otherChart']);
/** The review of a change that makes a new revision: what stops it, what it does, what happens if it fails, and one way to start it. */
export function ChangeReview({ facts, qualifier, options, standing, act, asked, texts = {}, words, failures, bare = false, charts, steps, children, instead, fix, about, more, affected }: FrameProps) {
  const { plan, run, news, making } = standing;
  const { noun, title } = words;
  const { release } = facts;
  const loss = useMemo(() => plan && lossIn(plan), [plan]), lost = loss?.objects.map(titleIn) ?? [], later = [...new Set([...loss?.later.map(titleIn) ?? [], ...(plan && 'fallback' in plan && loss && !loss.sure ? plan.fallback?.open.map(name => name.replace('/', ' ')) ?? [] : [])])].filter(name => !lost.includes(name)), [first] = plan ? blockers(plan.checks) : [];
  const fresh = useMemo(() => new Set(news && plan ? newIn(news.from, plan).map(({ id }) => id) : []), [news, plan]);
  // The text of a password is hidden in the changes, so nothing else says that it is not the person's.
  const emptySecrets = plan && 'values' in plan ? plan.values?.issues.filter(({ id, path }) => id === 'empty' && isSecretName(path.split('.'))) ?? [] : [];
  const lifted = plan ? acceptedIn(plan) : [];
  const named = [...lost, ...later], undo = undoOf(noun), what = capital(later.length ? lost.length && noun !== undo ? `${noun} or ${undo}` : undo : noun);
  const losing = loss && `${what} ${loss.sure ? 'deletes' : 'may delete'} ${some(named, 1) || 'data'}`;
  // The limit goes with the start and not with the plan.
  const policy = plan && !making ? { ...plan.options, timeout: options.timeout } : options;
  const stop = stopOf(standing), mine = run?.source === 'live' && plan !== undefined && run.plan === plan.id;
  const other = !mine && isActive(run);
  const pending = plan?.checks.some(({ id, state }) => id === 'pending' && state === 'fail');
  const { holds, field, later: afterwards } = useTypedName(standing, act);
  const begin = useBegun(plan?.id, act.start);
  const start = { id: 'start', label: startOn(words.start, facts), icon: words.icon, disabledReason: mine ? 'Plan already used' : other ? 'Another run in progress' : stop?.reason ?? holds ?? (act.limit.seconds === undefined ? 'Correct the timeout' : undefined), onSelect: begin } as const;
  const openRun = <Button size="compact" icon="activity" onClick={act.openRun}>Open run</Button>;
  return <>
    <ViewFrame label={title} header={<><ChangeHeader title={title} qualifier={qualifier} crumb={words.crumb} icon={words.icon} facts={facts} act={act} {...(deletes(noun) ? { danger: start } : { primary: start })}
      state={mine ? { role: 'info', label: 'Started' } : other ? { role: 'attention', label: 'Blocked' } : stop ? stop.face : { role: 'info', label: 'Ready' }}
      lines={[...(charts ? [{ text: charts }] : []), ...(plan ? [{ text: words.step ?? revStep(plan.from?.revision, plan.result) }] : facts.head ? [{ text: rev(facts.head.number) }] : [])]} />{steps}</>}>
      <div className={styles.change}><Stack gap={16}>
        {mine ? <Notice tone="info" live="status" title={run.state === 'unknown' ? 'Result unknown' : isActive(run) ? 'Run in progress' : 'Run ended'} actions={openRun} />
          : other ? <Notice tone="warning" live="status" title="Another run in progress" actions={openRun} />
          : <PlanNotices noun={noun} facts={facts} act={act} standing={standing} instead={instead} told={plan?.checks.filter(isTick).map(({ id }) => id)} loss={losing} about={about}>
            {pending && act.recover ? <Button size="compact" onClick={act.recover}>Review recovery…</Button> : first && fix?.(first.anew ? 'values' : first.id)}</PlanNotices>}
        {!mine && !other && emptySecrets.length > 0 && <Notice tone="warning" title={some(emptySecrets.map(emptyLine), 3)} />}
        {!mine && !other && <Ticks connection={facts.connection} home={release} standing={standing} act={act} field={field} />}
        {!mine && !other && afterwards}
        {plan && !bare && affected && <Stack direction="row"><SegmentedControl label="View" value={affected.open ? 'affected' : 'changes'} onValueChange={next => { affected.show(next === 'affected'); }} options={[{ value: 'changes', label: 'Changes', icon: 'file-diff' }, { value: 'affected', label: 'Affected', icon: 'waypoints' }]} /></Stack>}
        <div className={styles.review} aria-busy={making || undefined}>
          <div className={styles.column}>
            {plan ? affected?.open && !bare ? <Affected plan={plan} facts={facts} answer={affected.answer} /> : <>{!bare && <Changes plan={plan} noun={noun} connection={facts.connection} release={release} loss={loss} fresh={fresh} openText={act.openText} openObject={act.openObject} linkOf={act.linkOf} step={words.between} />}<Hooks connection={facts.connection} home={release} plan={plan} act={act} loss={loss} />{children}</> : !standing.refused && <LoadingBody label="Plan" columns={3} />}
          </div>
          <div className={styles.column}>
            {!bare && <OptionsCard limit={act.limit} options={{ ...policy, note: options.note }} note={act.note} failures={failures} change={act.change}>{more}</OptionsCard>}
            {/* The signature is a mark of the chart, and what the notice says is not said twice. */}
            {plan && <ChecksCard connection={facts.connection} home={release} checks={plan.checks.filter(check => check.id !== 'signature' && check.id !== first?.id && !lifted.includes(check) && !(isTick(check) && check.blocks))} warnings={plan.warnings.filter(({ id }) => !drawn.has(id))} about={about} />}
            {plan && 'room' in plan && plan.room && <RoomCard room={plan.room} now={standing.now} />}
          </div>
        </div>
      </Stack></div>
    </ViewFrame>
    {asked && <Sheet title={asked.planned ? 'Planned manifest' : 'Stored manifest'} meta={`${release.namespace} / ${release.name} · ${[asked.before, asked.after].filter(side => side !== undefined).map(rev).join(' → ')}`} onClose={() => { act.setParams({ sheet: undefined, object: undefined, hook: undefined }); }}>
      <ManifestSheet asked={asked} texts={texts} act={act} />
    </Sheet>}
  </>;
}
/** The review of a rollback. */
export function Review({ to, ...given }: ReviewProps<RollbackPlan> & { readonly to: number }) {
  const { facts: { release, deployed }, standing: { plan } } = given;
  // The way back to what is deployed already puts right what changed in the cluster.
  const repairs = deployed?.number === to;
  const [older, newer] = plan ? [plan.head, plan.target].map(mark => chartLine({ ...mark, number: mark.revision, change: { state: 'absent' } })) : [];
  const stays = plan ? leftIn(plan) : [];
  const added = plan ? some(leftBy(plan), 3) : '';
  return <ChangeReview {...given} about={id => id === 'added' ? added || undefined : undefined} charts={older && newer && older !== newer ? `${older} → ${newer}` : older} words={repairs ? { noun: 'rollback', title: `Repair ${release.name}`, crumb: 'Repair', icon: 'undo', start: 'Repair', between: `Live → ${rev(to)}`, ...(plan ? { step: `${rev(to)} again as ${rev(plan.result)}` } : {}) }
    : { noun: 'rollback', title: `Roll back ${release.name} to ${rev(to)}`, crumb: 'Rollback', icon: 'undo', start: 'Roll back' }}
    failures={[{ value: 'leave', label: 'Keep as is' }, { value: 'removeCreated', label: 'Delete created objects' }]}>
    {plan && stays.length > 0 && <SectionCard title="Not rolled back" count={stays.length + plan.moreLeft}><ListRows label="Not rolled back" rows={[...stays.map(({ name, object, meta }, index) => ({ id: `${index}`, title: object ? <Ref connection={given.facts.connection} of={object} home={release} /> : name, meta })), ...(plan.moreLeft ? [{ id: 'more', title: <Text tone="muted">{`+${plan.moreLeft} more`}</Text> }] : [])]} /></SectionCard>}
  </ChangeReview>;
}
/** The address names no revision to go back to. */
export const NoTarget = ({ openHistory }: { readonly openHistory: () => void }) => <div className={styles.message}>
  <EmptyState icon="undo" title="No revision chosen" action={{ label: 'Open history', onSelect: openHistory }} /></div>;
