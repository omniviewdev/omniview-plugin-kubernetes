import { Badge, Button, Disclosure, ListRows, Meter, Notice, PageHeader, SectionCard, Stack, Text, type PageHeaderCommand, type PageHeaderFact, type PageHeaderState } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { useBegun } from '../press';
import { nameOf, type ChangeFacts, type Connection, type ReleaseAct, type ReleaseName } from './facts';
import { aboutOf, blockers, blockLine, brief, byWeight, capital, checkFace, isRefusal, isUsed, LOSS, some, unknownLine, unsentWhy, type Check, type Room, type RoomOf, type Standing, type Warning } from './operations';
import { CopyRequest } from './parts';
import { busyWord, isRunning } from './standing';
import { Refs } from './refs';
import styles from './views.module.css';
import { accessRequest, age, plural } from './words';

// What the reviews of a rollback, an upgrade and a recovery have in common: a plan with checks, one way to start it, and the reasons why it cannot start now.

export type ChangeAct = Pick<ReleaseAct, 'copy' | 'openReleases' | 'setParams'> & {
  /** Absent before an install: there is no release yet. */
  readonly openRelease?: (() => void) | undefined;
  /** Opens the run of this release. */
  readonly openRun: () => void;
  /** Hands the plan to the host. The press on the button of a review is the yes. */
  readonly start: () => void;
  readonly recover?: (() => void) | undefined;
};

const nothing = () => undefined;
const LONGEST = 32;
/** `Upgrade on work / shop`: the button of a review says where, since nothing asks after it. */
export function startOn(verb: string, { connection: { label }, release: { namespace } }: Pick<ChangeFacts, 'connection' | 'release'>) {
  return `${verb} on ${label.length > LONGEST ? `${label.slice(0, LONGEST / 2)}…${label.slice(1 - LONGEST / 2)}` : label} / ${namespace}`;
}

type HeaderProps = { readonly title: string; readonly crumb: string; readonly icon: 'undo' | 'arrow-up' | 'plus' | 'copy' | 'trash' | 'activity'; readonly facts: ChangeFacts; readonly act: Pick<ChangeAct, 'openReleases' | 'openRelease'>; readonly state: PageHeaderState | undefined; readonly lines: readonly PageHeaderFact[];
  /** Tells its tab from another of the same title. */
  readonly qualifier?: string | undefined;
  readonly primary?: PageHeaderCommand | undefined; readonly danger?: PageHeaderCommand | undefined; readonly secondary?: readonly PageHeaderCommand[] | undefined };
export const ChangeHeader = ({ title, crumb, icon, facts: { release, connection, visual }, act, state, lines, qualifier, primary, danger, secondary }: HeaderProps) =>
  <PageHeader title={title} qualifier={qualifier} tile={{ icon, tone: 'blue', visual, marked: icon === 'trash' ? 'danger' : 'accent' }} state={state} facts={[{ text: release.namespace ? `${connection.label} / ${release.namespace}` : connection.label, identity: connection.identity }, ...lines]} commands={{ primary, danger, secondary }}
    path={[{ label: 'Helm releases', onSelect: act.openReleases }, ...(act.openRelease ? [{ label: release.name, onSelect: act.openRelease }] : []), { label: crumb }]} />;
/** What stands in the way, what came of the last try, and what another plan says differently, each in one line. `noun`: `rollback`. */
export function PlanNotices({ noun, facts, act, standing, instead, told = [], loss, about, children }: { readonly noun: string; readonly facts: ChangeFacts; readonly act: ChangeAct; readonly standing: Standing<{ readonly id: string; readonly basis: string; /** What a person chose. A plan that they had made with another choice is no news to them. */ readonly options?: object | undefined; readonly expires: string; readonly checks: readonly Check[] }>;
  /** The way out where there is no plan. Without it the same is asked again. */
  readonly instead?: ReactNode;
  /** The checks that the page itself shows, with their places. */
  readonly told?: readonly string[] | undefined;
  /** What a check is about, where the page knows more than its objects. */
  readonly about?: ((id: string) => string | undefined) | undefined;
  /** What data goes, in one line. */
  readonly loss?: string | undefined;
  /** The way out of the check that blocks. Without it the plan is made again. */
  readonly children?: ReactNode }) {
  const { plan, before, making, refused, sent, moved: change, news, now, again, away } = standing;
  // A look is at the plan on screen, and not at one that took its place a moment ago.
  const look = useBegun(plan?.id, news?.look ?? nothing), over = sent?.state === 'over' ? sent.outcome : undefined;
  const retry = (label: string) => <Button size="compact" icon="refresh" disabledReason={making ? 'Planning' : away} onClick={again}>{label}</Button>, openRun = <Button size="compact" onClick={act.openRun}>Open run</Button>;
  const [first, ...others] = plan ? blockers(plan.checks) : [], needs = [...new Set([first, ...others].flatMap(check => check?.needs ?? []))];
  const expired = plan && Date.parse(now) >= Date.parse(plan.expires);
  const used = isUsed(sent) || sent?.state === 'asked', said = first && (first.id === LOSS && loss && !first.anew ? { title: loss } : first.id === 'pending' && facts.head && isRunning(facts) ? { title: busyWord({ ...facts, head: facts.head })! } : blockLine(first, needs, about?.(first.id)));
  return <>
    {over?.status === 'unsent' && <Notice tone="warning" live="alert" title={`Not started: ${unsentWhy(over.reason)}`} />}
    {over?.status === 'ok' && <Notice tone="info" live="status" title={`${capital(noun)} started`} actions={openRun} />}
    {over?.status === 'cancelled' && <Notice tone="warning" live="alert" title="Result unknown" actions={<>{openRun}{retry('Plan again')}</>} />}
    {over?.status === 'error' && (isRefusal(over.code) ? <Notice tone="error" live="alert" title={`Refused: ${brief(over.message)}`} actions={retry('Plan again')} />
      : <Notice tone="warning" live="alert" title={`Result unknown: ${brief(over.message)}`} actions={<>{openRun}{retry('Plan again')}</>} />)}
    {away && <Notice tone="warning" live="status" title={away} />}
    {refused && <Notice tone="error" live="alert" title={`No plan: ${brief(refused.message)}`} actions={instead ?? retry('Try again')} />}
    {!used && change && <Notice tone="warning" live="alert" title={`Plan out of date: ${change}`} actions={retry('Plan again')} />}
    {!used && !change && expired && <Notice tone="warning" live="status" title="Plan expired" actions={retry('Plan again')} />}
    {!used && !change && first && said && !told.includes(first.id) && <Notice tone="error" title={said.title} description={'why' in said ? undefined : first.text}
      actions={children || <>{needs.length > 0 && <CopyRequest copy={act.copy} text={accessRequest(facts.connection.label, needs.join(', '), `${/^[aeiou]/.test(noun) ? 'An' : 'A'} ${noun} of ${nameOf(facts.release)} is blocked without it.`)} />}{retry('Check again')}</>}>{'why' in said ? said.why : undefined}</Notice>}
    {plan && news && !making && !used && <Notice tone={news.open ? 'warning' : 'info'} live="status" title={`Plan changed: ${some(news.said, 2)}`} actions={news.open && <Button size="compact" icon="eye" onClick={look}>Look at the change</Button>} />}
    {plan && before && !news && before.basis === plan.basis && JSON.stringify(before.options) === JSON.stringify(plan.options) && <Notice tone="info" live="status" title="Plan unchanged" />}
  </>;
}

const trimmed = (value: number, digits: number) => String(+value.toFixed(digits));
const cores = (milli: number) => trimmed(milli / 1000, Math.abs(milli) < 1000 ? 2 : 1);
const bytes = (value: number) => Math.abs(value) >= 2 ** 30 ? `${trimmed(value / 2 ** 30, 1)} Gi` : `${trimmed(value / 2 ** 20, 0)} Mi`;
const signed = (value: number, said: (value: number) => string) => `${value < 0 ? '−' : '+'}${said(Math.abs(value))}`;
function RoomRow({ label, of: { allocatable, requested, largest, asks, set }, said }: { readonly label: string; readonly of: RoomOf; readonly said: (value: number) => string }) {
  const free = requested === undefined ? undefined : Math.max(0, allocatable - requested), over = free !== undefined && asks > free;
  return <div className={styles.room}>
    <Text>{label}</Text>{set ? <Text>{signed(asks, said)}</Text> : <Text tone="muted">Not set</Text>}
    <Text tone="muted">{free === undefined ? `${said(allocatable)} in all` : `${said(free)} free of ${said(allocatable)}`}</Text>
    {requested !== undefined && <span><Meter label={label} max={allocatable} parts={[{ value: requested, label: `Used ${said(requested)}`, tone: 'neutral' }, ...(asks > 0 ? [{ value: asks, label: `This change ${said(asks)}`, tone: over ? 'error' as const : 'info' as const }] : [])]} /></span>}
    {largest !== undefined && <small><Text tone="muted">{`At most ${said(largest)} on one node`}</Text></small>}
  </div>;
}
/** What the nodes have free, and what the change asks for of it. */
export const RoomCard = ({ room: { nodes, read, cpu, memory, storage }, now }: { readonly room: Room; readonly now: string }) => <SectionCard title="Room" meta={read ? `${plural(nodes, 'node')} · ${age(read, now)} ago` : plural(nodes, 'node')} pad><Stack gap={12}>
  <RoomRow label="CPU" of={cpu} said={cores} /><RoomRow label="Memory" of={memory} said={bytes} />
  {storage > 0 && <div className={styles.room}><Text>Storage</Text><Text>{signed(storage, bytes)}</Text></div>}
</Stack></SectionCard>;

/** What needs a look, one line each. What passed is a number until a person opens it. */
export function ChecksCard({ connection, home, checks, warnings = [], about, spelled = false }: { readonly connection: Connection; readonly home: ReleaseName; readonly checks: readonly Check[]; readonly warnings?: readonly Warning[]; /** What a warning is about, where the page knows more than its objects. */ readonly about?: ((id: string) => string | undefined) | undefined; /** Says why something is not known also where the objects are named: the change can start all the same, and a person has to weigh it. */ readonly spelled?: boolean }) {
  const rows = byWeight(checks), open = rows.filter(({ state }) => state !== 'pass'), passed = rows.filter(({ state }) => state === 'pass');
  const row = (check: Check) => { const { role, label } = checkFace(check), why = unknownLine(check), known = aboutOf(check), said = why && (spelled || !known) ? <span className={styles.checkWhy}>{why}</span> : known; return { id: check.id, title: check.title, detail: check.needs.length ? some(check.needs, 2) : check.state === 'pass' ? undefined : said, meta: check.state === 'unknown' ? 'Unknown' : check.missing?.length ? 'Missing' : undefined, icon: <Badge status={role} label={label} focusable={false} />, tip: check.text }; };
  const notes = warnings.map(({ id, title, text, objects }) => ({ id: `warning:${id}`, title, detail: about?.(id) ?? (objects.length > 0 && <Refs connection={connection} ids={objects} home={home} />), icon: <Badge status="attention" label="Warning" focusable={false} />, tip: text }));
  return <SectionCard title="Checks"><Stack>
    <ListRows label="Checks to look at" rows={[...open.map(row), ...notes]} />
    {passed.length > 0 && <Disclosure title={`${passed.length} passed`}><ListRows label="Checks that passed" rows={passed.map(row)} /></Disclosure>}
  </Stack></SectionCard>;
}
