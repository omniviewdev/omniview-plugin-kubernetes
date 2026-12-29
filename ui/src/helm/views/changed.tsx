import { FieldPath, Icon, IconButton, KeyValue, Link, MiddleEllipsis, SectionCard, Stack, Status, StepStrip, Text, tip, type IconName, type Step } from '@omniviewdev/kit';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { changeRows } from './differences';
import { idOf, isUnanswered, valueOf, whyNot, type Asked, type ChangedObject, type ChangeSet, type HookMember, type ReleaseAct, type ReleaseFacts, type Revision } from './facts';
import { glyphOf, namedIn, releaseGlyph, stepOf as stepOfRef } from './objects';
import { Unknown } from './parts';
import { Kind, useLinks } from './refs';
import { stagesOf, took, type Stages } from './stages';
import { chartLine, hookStatusIn } from './standing';
import styles from './views.module.css';
import { amount, differences, helmFace, makerWord, plural, rev, when, workOf } from './words';

// What the newest revision did, as the overview and the history tell it alike.

/** What a stage of hooks came to. */
function stepOf(name: string, { hooks, mark }: Stages): Step | undefined {
  const did = hooks.flatMap(hook => mark(hook, name) ?? []), of = did.length, count = (word: typeof did[number]) => did.filter(item => item === word).length;
  if (!of) return undefined;
  const part = (word: typeof did[number]) => ({ name, count: count(word), ...(count(word) < of ? { of } : {}) });
  if (count('failed')) return { ...part('failed'), word: 'failed', role: 'error' };
  if (count('running')) return { ...part('running'), word: 'running', role: 'progress' };
  if (count('passed')) return { ...part('passed'), word: 'passed', role: count('passed') < of ? undefined : 'healthy' };
  return count('unknown') ? { ...part('unknown'), word: 'not recorded', role: 'stopped' } : { name, count: of, word: 'not run', role: 'stopped' };
}
function stepsOf({ head, coverage }: ReleaseFacts, stages: Stages): readonly Step[] {
  if (!stages.hooks.length) return [];
  const objects = head.change.state === 'absent' ? undefined : valueOf(head.change)?.objects, moved = objects && valueOf(objects);
  const written = moved ? moved.added + moved.removed + moved.differs : head.change.state === 'absent' && head.number === 1 ? coverage.manifest : undefined;
  const step: Step | undefined = written === undefined || !stages.objects ? undefined : stages.objects === 'not applied' ? { name: 'objects', count: written, word: 'not applied', role: 'stopped' }
    : stages.objects === 'unknown' ? { name: 'unknown', count: written, word: written === 1 ? 'object' : 'objects', icon: 'circle-help' }
    : { name: 'objects', count: written, word: moved ? 'changed' : 'created', icon: moved ? 'pencil' : 'plus' };
  const at = (name: string | undefined) => name === undefined ? undefined : stepOf(name, stages);
  return [at(stages.before), step, at(stages.after), stepOf('test', stages)].filter(item => item !== undefined);
}
/** `7 of 10 hooks ran`. One that ran at two stages counts once. */
const ranLine = ({ hooks, ran }: Stages, more: number) => !hooks.length ? undefined : ran === undefined ? plural(hooks.length + more, 'hook') : `${amount(ran)} of ${plural(hooks.length + more, 'hook')} ran`;
const useStages = ({ members, head, record, pending }: ReleaseFacts) => useMemo(() => stagesOf({ members, head, record, pending }), [members, head, record, pending]);
const Steps = ({ facts, stages }: { readonly facts: ReleaseFacts; readonly stages: Stages }) => { const steps = stepsOf(facts, stages); return steps.length > 0 && <div className={styles.strip}><StepStrip label={`What ${rev(facts.head.number)} did`} steps={steps} /></div>; };

type Line = { readonly id: string; readonly icon: IconName; readonly says: string; readonly tone?: 'link' | undefined; readonly kind: ReactNode; readonly name?: ReactNode; readonly detail: ReactNode };
/** Lines of one grid, so that kinds, names and details each begin at one place. */
const Lines = ({ label, lines }: { readonly label: string; readonly lines: readonly Line[] }) => <ul className={styles.lines} aria-label={label} data-ov-stem-group="">
  {lines.map(({ id, icon, says, tone, kind, name, detail }) => <li key={id}>
    <span className={styles.sign} data-tone={tone} role="img" aria-label={says} {...tip(says)}><Icon name={icon} /></span>
    <span className={styles.what}>{kind}</span>{name !== undefined && <span className={styles.cut}>{name}</span>}<span className={styles.told} data-wide={name === undefined || undefined}>{detail}</span></li>)}
</ul>;

/** The sign of an object, and what it says. Only what Helm finished is called changed. */
const signOf = (change: ChangedObject['change'], objects: Stages['objects']) => objects === 'written' ? { icon: signs[change], says: differences[change] } : objects === 'not applied' ? { icon: 'circle-minus' as const, says: 'Not applied' } : { icon: 'circle-help' as const, says: 'Unknown if applied' };
const signs = { added: 'plus', removed: 'minus', differs: 'pencil' } as const;
/** The place that changed, and how many others did. While nobody has looked into it the line is as high. */
function Places({ object }: { readonly object: ChangedObject }) {
  if (object.change !== 'differs') return <Text tone="muted">{differences[object.change]}</Text>;
  if (!object.places) return null;
  const { named: [first, ...rest], unnamed } = namedIn(object.places, ({ from, to }) => from?.masked === true || to?.masked === true), left = unnamed + (object.more ?? 0);
  if (!first) return left > 0 && <Text tone="muted">{plural(left, 'field')}</Text>;
  return left ? <span className={styles.places}><FieldPath path={first.path} /><Text tone="muted">{`+${amount(rest.length + left)}`}</Text></span> : <FieldPath path={first.path} more={rest.map(({ path }) => path)} />;
}

/** True once a question waits for its answer longer than one should. */
function useSlow(waits: boolean): boolean {
  const [slow, set] = useState(false);
  if (slow && !waits) set(false);
  useEffect(() => { if (!waits) return; const timer = setTimeout(() => { set(true); }, SLOW); return () => { clearTimeout(timer); }; }, [waits]);
  return slow && waits;
}
const SLOW = 3000;

/** So many objects stand here. The history has them all. */
const LISTED = 4;
/** What the newest revision changed: a failed hook first, then the objects, then what else moved and the newer chart. `compared`: the look into both records, which knows the places. */
export function ChangeCard({ facts, act, compared }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly compared?: Asked<ChangeSet> | undefined }) {
  const { head, now, newer, deployed, health, connection, release, visual, coverage, record } = facts, { chart, tab } = act.link;
  const stages = useStages(facts), linkOf = useLinks(facts, act), slow = useSlow(compared?.state === 'reading'), stem = `${release.name}-`;
  if (head.unread) return null;
  const change = valueOf(head.change), asked = compared && compared.state !== 'reading' ? valueOf(compared) : undefined;
  const places = new Map((asked?.objects && valueOf(asked.objects)?.listed)?.map(item => [item.id, item])), objects = ((change?.objects && valueOf(change.objects)?.listed) ?? []).toSorted((a, b) => stepOfRef(a.ref) - stepOfRef(b.ref) || a.ref.kind.localeCompare(b.ref.kind));
  const moved = change?.objects && valueOf(change.objects), left = moved ? moved.added + moved.removed + moved.differs - Math.min(objects.length, LISTED) : 0;
  const { objects: became } = stages, done = became === 'written', says = done ? 'Changed' : signOf('differs', became).says, icon = done ? 'pencil' as const : signOf('differs', became).icon;
  // It is said once and in the head, where it moves no line.
  const blind = compared && compared.state !== 'reading' && objects.some(({ change: how }) => how === 'differs') ? asked ? asked.objects && isUnanswered(asked.objects) ? whyNot(asked.objects) : undefined : isUnanswered(compared) ? whyNot(compared) : undefined : undefined;
  const settled = head === deployed && valueOf(health)?.word === 'Ready';
  const named = (name: string, to: ReturnType<typeof linkOf>) => { const shown = <MiddleEllipsis stem={stem}>{name}</MiddleEllipsis>; return to ? <Link to={to}>{shown}</Link> : shown; };
  const hookTo = ({ ref }: ChangedObject) => { const found = stages.hooks.find(hook => idOf(hook.ref) === idOf(ref)); return found && tab('topology', { lens: 'hooks', on: found.id }); };
  const lines: Line[] = became === undefined ? [] : [
    ...stages.hooks.filter(hook => hookStatusIn(facts, hook) === 'Failed').map(({ id, ref, hook: { from, to, reason } }): Line => ({ id: `hook:${id}`, icon: 'status-error', says: 'Failed', kind: <Kind visual={glyphOf(connection, ref)}>{ref.kind}</Kind>,
      name: named(ref.name, tab('topology', { lens: 'hooks', on: id })), detail: reason ?? (from && to ? `Failed after ${took(from, to)}` : 'Failed') })),
    ...objects.slice(0, LISTED).map((object): Line => ({ id: `${object.change}:${object.id}`, ...signOf(object.change, became),
      kind: <span className={styles.about}><Kind visual={glyphOf(connection, object.ref)}>{object.ref.kind}</Kind>{object.hook && <Text tone="muted">hook</Text>}</span>, name: named(object.ref.name, object.change === 'removed' ? undefined : object.hook ? hookTo(object) : linkOf(object.id)), detail: <Places object={places.get(object.id) ?? object} /> })),
    ...(left > 0 && change ? [{ id: 'more', icon, says, kind: 'Objects', detail: <Link to={tab('history', { from: rev(change.against), to: rev(head.number) })}>{`+${amount(left)}`}</Link> } satisfies Line] : []),
    ...(moved?.unidentified ? [{ id: 'unidentified', icon, says, kind: 'Objects', detail: <Unknown why="Some not compared" word /> } satisfies Line] : []),
    ...(head.comment ? [{ id: 'note', icon: 'file-text', says: 'Note', kind: 'Note', detail: head.comment } satisfies Line] : []),
    ...(change ? changeRows({ ...change, objects: change.objects && valueOf(change.objects) ? undefined : change.objects }, chart).map(({ id, label, value }): Line => ({ id: id ?? label, icon, says, kind: label, detail: value }))
      : head.change.state === 'absent' && chartLine(head) ? [{ id: 'chart', icon: 'package', says: 'Chart', kind: 'Chart', detail: chart && head.version ? <Link to={chart(head.version)}>{chartLine(head)!}</Link> : chartLine(head) } satisfies Line] : []),
    ...(settled && newer && chart ? [{ id: 'newer', icon: 'arrow-up', tone: 'link', says: 'Newer chart', kind: <Kind visual={releaseGlyph(connection, visual)}>Newer chart</Kind>, name: <Link to={chart(newer.version)} label={`Chart ${newer.version}`}><MiddleEllipsis>{newer.name}</MiddleEllipsis></Link>,
      detail: <span className={styles.code}><Text tone="muted">{`${head.version ?? ''} → `}</Text>{newer.version}</span> } satisfies Line] : []),
  ];
  const against = change?.against, first = !change && head.change.state === 'absent', number = rev(head.number), at = became ? head.at : record.deleted;
  const title = became === undefined ? head.status : first ? done ? `Installed as ${number}` : `Install of ${number}` : done ? `Changed in ${number}` : `Changes of ${number}`;
  if (became === undefined && !stages.hooks.length) return null;
  const meta = [at && when(at, now), ranLine(stages, coverage.moreHooks)].filter(Boolean).join(' · ');
  return <SectionCard title={title} meta={meta || undefined}
    actions={<>{slow && <Status role="progress">Comparing</Status>}{blind && <Unknown word why={blind} />}{against !== undefined && <IconButton size="row" icon="git-compare" label={`Compare ${rev(against)} with ${rev(head.number)}`} onClick={() => { act.openTab('history', { from: rev(against), to: rev(head.number) }); }} />}</>}>
    <Steps facts={facts} stages={stages} />
    {lines.length > 0 && <Lines label={title} lines={lines} />}
    {became && !change && head.change.state !== 'absent' && <Stack pad={12}><Unknown word why={head.change.state === 'unknown' ? head.change.reason : undefined} /></Stack>}
    {became && change && !lines.length && <Stack pad={12}><Text tone="muted">No changes</Text></Stack>}
  </SectionCard>;
}

/** How an operation ended, in Helm's own words where they are few. */
function endOf({ status, note }: Revision) {
  if (status === 'Failed') return { role: 'error' as const, label: `${/^(Upgrade|Rollback)\b/.exec(note ?? '')?.[1] ?? 'Install'} failed` };
  const work = workOf(status);
  return work ? { role: 'progress' as const, label: status } : note?.endsWith(' complete') ? { role: 'healthy' as const, label: note } : status === 'Unknown state' || status === 'Unreadable' ? helmFace(status) : undefined;
}
/** The record of one revision, and for the newest one what it did. Of an older one Helm keeps no run that is read here. */
export function RevisionCard({ facts, act, shown }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly shown: Revision }) {
  const { head, now, coverage } = facts, stages = useStages(facts), isHead = shown.number === head.number, { chart } = act.link, end = shown.unread ? undefined : endOf(shown);
  const meta = [shown.at && when(shown.at, now), isHead && ranLine(stages, coverage.moreHooks)].filter(Boolean).join(' · ');
  return <SectionCard title={rev(shown.number)} status={end} meta={meta || undefined}>
    {isHead && <Steps facts={facts} stages={stages} />}
    <Stack pad={12}><KeyValue columns={3} labelWidth={96} rows={shown.unread ? [{ label: 'Record', value: <Unknown word why={shown.unread} /> }] : [
      ...(shown.comment ? [{ label: 'Note', value: shown.comment, wide: true }] : []), ...(shown.note && shown.note !== end?.label ? [{ label: 'Message', value: shown.note, wide: true }] : []),
      { label: 'Chart', value: chart && shown.version && chartLine(shown) ? <Link to={chart(shown.version)}>{chartLine(shown)!}</Link> : chartLine(shown) }, { label: 'App version', value: shown.app }, ...(shown.by ? [{ label: 'Stored by', value: makerWord(shown.by) }] : [])]} /></Stack>
  </SectionCard>;
}
/** A hook of the newest revision that failed, where a page tells of one alone. */
export const failedHookIn = (facts: ReleaseFacts) => facts.members.find((item): item is HookMember => item.relation === 'hook' && item.hook.status === 'Failed');
