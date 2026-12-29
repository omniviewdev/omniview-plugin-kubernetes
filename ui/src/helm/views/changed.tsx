import { Button, FieldPath, Icon, IconButton, KeyValue, Link, MiddleEllipsis, SectionCard, Stack, Status, StepStrip, Text, tip, type IconName, type Step } from '@omniviewdev/kit';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { isSame } from './compared';
import { behindWord, changeRows, sameWord } from './differences';
import { idOf, isUnanswered, valueOf, unknown, whyNot, type Asked, type ChangedObject, type ChangeSet, type ObjectRef, type ReleaseAct, type ReleaseFacts, type Revision } from './facts';
import { awayIn, glyphOf, NAME_END, namedIn, releaseGlyph, stepOf as stepOfRef } from './objects';
import { Unknown } from './parts';
import { Kind, Placed, useLinks } from './refs';
import { stagesOf, took, type Stages } from './stages';
import { chartLine, hookStatusIn } from './standing';
import styles from './views.module.css';
import { amount, differences, helmFace, makerWord, isHookTrouble, plural, rev, when, workOf, type HookStatus } from './words';

// What the newest revision did, as the overview and the history tell it alike.

/** What a stage of hooks came to. */
function stepOf(name: string, { hooks, mark }: Stages): Step | undefined {
  const did = hooks.flatMap(hook => mark(hook, name) ?? []), of = did.length, count = (word: typeof did[number]) => did.filter(item => item === word).length;
  if (!of) return undefined;
  // What went wrong says how many, and not of how many: the hooks have a view of their own.
  if (count('failed')) return { name, count: count('failed'), word: 'failed', role: 'error' };
  if (count('waited')) return { name, count: count('waited'), word: 'wait ended', role: 'attention' };
  if (count('not passed')) return { name, count: count('not passed'), word: 'did not pass', role: 'attention' };
  const part = (word: typeof did[number]) => ({ name, count: count(word), ...(count(word) < of ? { of } : {}) });
  if (count('running')) return { ...part('running'), word: 'running', role: 'progress' };
  if (count('passed')) return { ...part('passed'), word: 'passed', role: count('passed') < of ? undefined : 'healthy' };
  return count('unknown') ? { ...part('unknown'), word: 'not recorded', role: 'stopped' } : { name, count: of, word: 'not run', role: 'stopped' };
}
function stepsOf({ head, coverage }: ReleaseFacts, stages: Stages): readonly Step[] {
  if (!stages.hooks.length) return [];
  const objects = valueOf(head.change)?.objects, moved = objects && valueOf(objects);
  // Where nobody knows what was there before, it is all that the revision has.
  const sent = stages.objects === 'applied' || !moved ? coverage.manifest : moved.added + moved.removed + moved.differs;
  const step: Step | undefined = !stages.objects ? undefined : stages.objects === 'not applied' ? { name: 'objects', count: sent, word: 'not applied', role: 'stopped' }
    : stages.objects === 'changed' ? { name: 'objects', count: sent, word: 'changed', icon: 'pencil' }
    : { name: stages.objects, count: sent, word: sent === 1 ? 'object' : 'objects', icon: stages.objects === 'applied' ? 'check' : 'circle-help' };
  const at = (name: string | undefined) => name === undefined ? undefined : stepOf(name, stages);
  // Nobody tests what did not come to an end, so only a test that ran is told there.
  const test = stages.finished || stages.hooks.some(hook => !['not run', undefined].includes(stages.mark(hook, 'test'))) ? stepOf('test', stages) : undefined;
  // Without a name of the operation the stages that came stand for themselves.
  const came = stages.before ? [at(stages.before), step, at(stages.after)] : [step, ...stages.all.filter(stage => stage !== 'test' && stages.hooks.some(hook => !['not run', 'unknown', undefined].includes(stages.mark(hook, stage)))).map(at)];
  return [...came, test].filter(item => item !== undefined);
}
/** `7 of 10 hooks ran`. One that ran at two stages counts once. */
const ranLine = ({ hooks, ran }: Stages, more: number) => !hooks.length ? undefined : `${amount(ran)} of ${plural(hooks.length + more, 'hook')} ran`;
const useStages = ({ members, head, record, pending }: ReleaseFacts) => useMemo(() => stagesOf({ members, head, record, pending }), [members, head, record, pending]);
const Steps = ({ facts, stages }: { readonly facts: ReleaseFacts; readonly stages: Stages }) => { const steps = stepsOf(facts, stages); return steps.length > 0 && <div className={styles.strip}><StepStrip label={`What ${rev(facts.head.number)} did`} steps={steps} /></div>; };

type Line = { readonly id: string; readonly icon: IconName; readonly says: string; readonly tone?: 'link' | undefined; readonly kind: ReactNode; readonly name?: ReactNode; readonly detail: ReactNode };
/** Lines of one grid, so that kinds, names and details each begin at one place. */
const Lines = ({ label, lines }: { readonly label: string; readonly lines: readonly Line[] }) => <ul className={styles.lines} aria-label={label} data-ov-stem-group="">
  {lines.map(({ id, icon, says, tone, kind, name, detail }) => <li key={id}>
    <span className={styles.sign} data-tone={tone} role="img" aria-label={says} {...tip(says)}><Icon name={icon} /></span>
    <span className={styles.what}>{kind}</span>{name !== undefined && <span className={styles.cut}>{name}</span>}<span className={styles.told} data-wide={name === undefined || undefined}>{detail}</span></li>)}
</ul>;

type Sign = { readonly icon: IconName; readonly says: string };
const signs = { added: 'plus', removed: 'minus', differs: 'pencil', kept: 'pin', mayRemain: 'circle-help' } as const;
/** The sign of an object, and what it says of it. Added and removed are said only where Helm finished. */
function signOf(change: ChangedObject['change'], { objects, finished }: Stages): Sign {
  switch (objects) {
    case 'applied': return { icon: 'check', says: 'Applied' };
    case 'changed': return finished || change === 'kept' || change === 'mayRemain' ? { icon: signs[change], says: differences[change] } : { icon: 'pencil', says: 'Changed' };
    case 'not applied': return { icon: 'circle-minus', says: 'Not applied' };
    default: return { icon: 'circle-help', says: 'Unknown if applied' };
  }
}
/** A hook is no object of the release: it stands for its own run. */
const ran: Record<HookStatus, Sign> = {
  Succeeded: { icon: 'status-success', says: 'Succeeded' }, Failed: { icon: 'status-error', says: 'Failed' }, 'Wait ended': { icon: 'status-warning', says: 'Wait ended' }, 'Did not pass': { icon: 'status-warning', says: 'Did not pass' }, Running: { icon: 'loader-circle', says: 'Running' }, 'Not run': { icon: 'circle-minus', says: 'Not run' }, Unknown: { icon: 'circle-help', says: 'Unknown' },
};
/** The place that changed, and how many others did. While nobody has looked into it the line is as high. */
function Places({ object, revision }: { readonly object: ChangedObject; readonly revision: string }) {
  // This is of the two records, and true whatever Helm did.
  if (object.change === 'mayRemain') return <Text tone="muted">{differences.mayRemain}</Text>;
  if (object.change !== 'differs') return <Text tone="muted">{object.change === 'added' ? `New in ${revision}` : `Not in ${revision}`}</Text>;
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
const LISTED = 4, FEW = 2;
/** What the newest revision changed: a failed hook first, then the objects, then what else moved and the newer chart. `compared`: the look into both records, which knows the places. */
export function ChangeCard({ facts, act, compared }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly compared?: Asked<ChangeSet> | undefined }) {
  const { head, now, newer, deployed, health, connection, release, visual, coverage, record } = facts, { chart, tab } = act.link;
  const stages = useStages(facts), linkOf = useLinks(facts, act), slow = useSlow(compared?.state === 'reading'), [open, setOpen] = useState(false), stem = `${release.name}-`;
  if (head.unread) return null;
  const number = rev(head.number), hookTo = (id: string) => tab('topology', { lens: 'hooks', on: id });
  const change = valueOf(head.change), asked = compared && compared.state !== 'reading' ? valueOf(compared) : undefined;
  const places = new Map((asked?.objects && valueOf(asked.objects)?.listed)?.map(item => [item.id, item])), listed = ((change?.objects && valueOf(change.objects)?.listed) ?? []).toSorted((a, b) => stepOfRef(a.ref) - stepOfRef(b.ref) || a.ref.kind.localeCompare(b.ref.kind)), stays = (how: 'kept' | 'mayRemain') => listed.filter(({ change: found }) => found === how), kept = stays('kept'), may = stays('mayRemain'), objects = listed.filter(item => !item.hook && !kept.includes(item) && !may.includes(item));
  const moved = change?.objects && valueOf(change.objects), left = moved ? moved.added + moved.removed + moved.differs - Math.min(objects.length, LISTED) : 0;
  const troubled = stages.hooks.filter(hook => isHookTrouble(hookStatusIn(facts, hook))), hookOf = ({ ref }: ChangedObject) => stages.hooks.find(hook => idOf(hook.ref) === idOf(ref));
  // One that is told above for what became of it is not told again for what changed in it.
  const changedHooks = listed.filter(item => item.hook && !troubled.some(hook => hook === hookOf(item))), alike = moved?.hooks, moreHooks = alike ? alike.added + alike.removed + alike.differs - listed.filter(({ hook }) => hook).length + Math.max(0, changedHooks.length - FEW) : 0;
  const { objects: became } = stages, done = stages.finished, { icon, says } = done ? { icon: 'pencil' as const, says: 'Changed' } : signOf('differs', stages);
  // It is said once and in the head, where it moves no line.
  const blind = compared && compared.state !== 'reading' && listed.some(({ change: how }) => how === 'differs') ? asked ? asked.objects && isUnanswered(asked.objects) ? whyNot(asked.objects) : undefined : isUnanswered(compared) ? whyNot(compared) : undefined : undefined;
  const settled = head === deployed && valueOf(health)?.word === 'Ready';
  const named = (ref: ObjectRef, to: ReturnType<typeof linkOf>) => { const { name } = ref, shown = <MiddleEllipsis stem={stem} tail={NAME_END}>{name}</MiddleEllipsis>; return <Placed name={name} stem={stem} namespace={awayIn(ref, release)}>{to ? <Link to={to}>{shown}</Link> : shown}</Placed>; };
  const behind = moved?.behind, linkTo = (ref: ObjectRef) => act.link.object?.({ id: idOf(ref), ref, relation: 'neighbour', live: unknown('Not read') });
  const lines: Line[] = became === undefined ? [] : [
    ...troubled.map((hook): Line => { const { id, ref, hook: { from, to, reason } } = hook, status = hookStatusIn(facts, hook); return { id: `hook:${id}`, ...ran[status], kind: <Kind visual={glyphOf(connection, ref)}>{ref.kind}</Kind>,
      name: named(ref, hookTo(id)), detail: reason ?? (from && to ? `${status} after ${took(from, to)}` : status) }; }),
    ...[...objects.slice(0, LISTED), ...kept.slice(0, FEW), ...may.slice(0, FEW)].map((object): Line => ({ id: `${object.change}:${object.id}`, ...signOf(object.change, stages),
      kind: <Kind visual={glyphOf(connection, object.ref)}>{object.ref.kind}</Kind>, name: named(object.ref, object.change === 'mayRemain' ? linkTo(object.ref) : object.change === 'removed' || object.change === 'kept' ? undefined : linkOf(object.id)), detail: <Places object={places.get(object.id) ?? object} revision={number} /> })),
    ...(left > 0 && change ? [{ id: 'more', icon, says, kind: 'Objects', detail: <Link to={tab('history', { from: rev(change.against), to: rev(head.number) })}>{`+${amount(left)}`}</Link> } satisfies Line] : []),
    ...([['kept', kept], ['mayRemain', may]] as const).flatMap(([how, { length }]): Line[] => { const all = moved?.[how] ?? 0; return all > FEW ? [{ id: how, icon: signs[how], says: differences[how], kind: differences[how], detail: `+${amount(all - Math.min(length, FEW))}` }] : []; }),
    ...(behind ? [{ id: 'behind', icon: signs.mayRemain, says: differences.mayRemain, kind: <Button size="row" variant="ghost" icon={open ? 'chevron-down' : 'chevron-right'} aria-expanded={open} onClick={() => { setOpen(!open); }}>{behindWord(behind)}</Button>, detail: null } satisfies Line] : []),
    ...(behind && open ? [...behind.listed.map((ref): Line => ({ id: `behind:${idOf(ref)}`, icon: signs.mayRemain, says: differences.mayRemain, kind: <Kind visual={glyphOf(connection, ref)}>{ref.kind}</Kind>, name: named(ref, linkTo(ref)), detail: null })),
      ...(behind.count > behind.listed.length ? [{ id: 'behind:more', icon: signs.mayRemain, says: differences.mayRemain, kind: 'Objects', detail: `+${amount(behind.count - behind.listed.length)}` } satisfies Line] : [])] : []),
    ...changedHooks.slice(0, FEW).map((item): Line => { const hook = hookOf(item), status = hook ? hookStatusIn(facts, hook) : 'Not run'; return { id: `changed:${item.id}`, ...ran[status],
      kind: <span className={styles.about}><Kind visual={glyphOf(connection, item.ref)}>{item.ref.kind}</Kind><Text tone="muted">hook</Text></span>, name: named(item.ref, hook && hookTo(hook.id)), detail: <Places object={places.get(item.id) ?? item} revision={number} /> }; }),
    ...(moreHooks > 0 ? [{ id: 'hooks', icon: 'workflow', says: 'Hooks', kind: 'Hooks', detail: <Link to={tab('topology', { lens: 'hooks' })}>{`+${amount(moreHooks)}`}</Link> } satisfies Line] : []),
    ...(moved?.unidentified ? [{ id: 'unidentified', icon, says, kind: 'Objects', detail: <Unknown why="Some not compared" word /> } satisfies Line] : []),
    ...(head.comment ? [{ id: 'note', icon: 'file-text', says: 'Note', kind: 'Note', detail: head.comment } satisfies Line] : []),
    ...(change ? changeRows({ ...change, objects: change.objects && valueOf(change.objects) ? undefined : change.objects }, chart).map(({ id, label, value }): Line => ({ id: id ?? label, icon, says, kind: label, detail: value }))
      : head.change.state === 'absent' && chartLine(head) ? [{ id: 'chart', icon: 'package', says: 'Chart', kind: 'Chart', detail: chart && head.version ? <Link to={chart(head.version)}>{chartLine(head)!}</Link> : chartLine(head) } satisfies Line] : []),
    ...(settled && newer && chart ? [{ id: 'newer', icon: 'arrow-up', tone: 'link', says: 'Newer chart', kind: <Kind visual={releaseGlyph(connection, visual)}>Newer chart</Kind>, name: <Link to={chart(newer.version)} label={`Chart ${newer.version}`}><MiddleEllipsis>{newer.name}</MiddleEllipsis></Link>,
      detail: <span className={styles.code}><Text tone="muted">{`${head.version ?? ''} → `}</Text>{newer.version}</span> } satisfies Line] : []),
  ];
  const against = change?.against, first = became === 'applied' || head.change.state === 'absent', before = facts.revisions.items.find(item => item.number < head.number), at = became ? head.at : record.deleted;
  const title = became === undefined ? head.status : first ? done ? `Installed as ${number}` : `Install of ${number}` : done ? `Changed in ${number}` : `Changes of ${number}`;
  if (became === undefined && !stages.hooks.length) return null;
  const meta = [became && against !== undefined && against !== before?.number && `vs ${rev(against)}`, at && when(at, now), ranLine(stages, coverage.moreHooks)].filter(Boolean).join(' · ');
  return <SectionCard title={title} meta={meta || undefined}
    actions={<>{slow && <Status role="progress">Comparing</Status>}{blind && <Unknown word why={blind} />}{against !== undefined && <IconButton size="row" icon="git-compare" label={`Compare ${rev(against)} with ${rev(head.number)}`} onClick={() => { act.openTab('history', { from: rev(against), to: rev(head.number) }); }} />}</>}>
    <Steps facts={facts} stages={stages} />
    {became && change && (moved?.kept || moved?.mayRemain ? false : isSame(change)) && (against !== before?.number || !lines.length) && <Stack pad={12}><Text tone="muted">{sameWord(change, before?.number)}</Text></Stack>}
    {lines.length > 0 && <Lines label={title} lines={lines} />}
    {became && became !== 'not applied' && !first && !change && <Stack pad={12}><Unknown word why={head.change.state === 'unknown' ? head.change.reason : undefined} /></Stack>}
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
