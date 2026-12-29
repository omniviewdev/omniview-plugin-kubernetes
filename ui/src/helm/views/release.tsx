import { Button, CodeEditor, EmptyState, KeyValue, Notice, PageHeader, Sheet, Stack, TabPanel, Tabs, Text, ViewFrame, type MenuItem, type PageHeaderCommand, type PageHeaderCommands, type PageHeaderFact, type PageHeaderMenuItem, type PageHeaderState } from '@omniviewdev/kit';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

import type { AskedText } from './compared';
import { ownObjects } from './contents';
import { healthFaceOf, managerLine, managerWord, match, releaseSheets, releaseTabs, toolOf, valueOf, type HookMember, type Member, type Params, type ReleaseAct, type ReleaseFacts, type ReleaseName, type ReleaseSheet, type ReleaseTab, type Revision, type Unanswered } from './facts';
import { ManifestSheet, type Texts } from './manifest';
import { loggedKind, releaseTile, restarts, titleOf } from './objects';
import { Clock, FactsCard, HookDetails, Masked, Named, When } from './parts';
import { busyWord, cannotUpgrade, chartLine, headFace, isRunning, isStale, isStateOld, recoveryAt } from './standing';
import styles from './views.module.css';
import { waysOut } from './wayOut';
import { absolute, amount, clock, face, isPending, makerWord, rev, when, type Face } from './words';

/** An operation that runs leads. Otherwise health does, as in the list. Where nobody read it, Helm's own state does, if it asks for attention at all. */
function chipOf(facts: ReleaseFacts): Face | undefined {
  const { health } = facts, read = healthFaceOf(health), stored = headFace(facts);
  if (isRunning(facts)) return stored;
  const own = stored.role !== 'stopped' ? stored : undefined;
  return match(health, { known: () => read, stale: () => read, denied: () => own ?? read, absent: () => own, unknown: (_, word) => own ?? (word ? undefined : face('stopped', 'Unknown')) });
}

/** As many workloads as a menu names. The others are on the tab of the resources. */
const NAMED = 20;
function choicesOf(workloads: readonly Member[], act: ReleaseAct, choose: (member: Member) => void): readonly MenuItem[] {
  return [...workloads.slice(0, NAMED).map((item): MenuItem => ({ kind: 'action', id: item.id, label: `${titleOf(item.ref)}${item.ref.namespace ? ` in ${item.ref.namespace}` : ''}`, onSelect: () => { choose(item); } })),
    ...(workloads.length > NAMED ? [{ kind: 'separator', id: 'more' }, { kind: 'action', id: 'all', label: 'All resources', onSelect: () => { act.openTab('resources'); } }] as const : [])];
}

function commandsOf(facts: ReleaseFacts, act: ReleaseAct, onOverview: boolean): PageHeaderCommands {
  const { head, deployed, health, rollback: back, newer, members, record, pending, manager } = facts;
  const sheet = (sheet: ReleaseSheet) => () => { act.setParams({ sheet, object: undefined, diff: undefined, at: undefined }); };
  const against = valueOf(head.change)?.against;
  const hooks = members.some(item => item.relation === 'hook');
  const failedHook = members.find(item => item.relation === 'hook' && item.hook.status === 'Failed');
  const utility: PageHeaderCommand | undefined = act.refresh && { id: 'refresh', label: 'Refresh release', onSelect: act.refresh };
  const compare: PageHeaderCommand[] = against === undefined ? [] : [{
    id: 'compare', label: `Compare ${rev(against)} vs ${rev(head.number)}`, icon: 'git-compare', onSelect: () => { act.openTab('history', { from: rev(against), to: rev(head.number) }); } }];
  const { rollback: goBack, recover, upgrade: goUp, compareLive, openRun, install, uninstall } = act;
  const recovery: PageHeaderMenuItem[] = recover ? [{ id: 'recover', icon: 'undo', label: 'Review recovery…', onSelect: recover }] : [];
  const busy = busyWord(facts);
  const rollback: PageHeaderCommand[] = back && goBack ? [{ id: 'rollback', label: `Review rollback to ${rev(back.to)}…`, icon: 'undo', disabledReason: busy, onSelect: () => { goBack(back.to); } }] : [];
  const { logs: read, restart: again, working } = act, speaking = read ? ownObjects(members, loggedKind) : [], turning = again ? ownObjects(members, restarts) : [];
  const logs: PageHeaderCommand[] = read && speaking[0] ? [{ id: 'logs', label: 'Logs', icon: 'scroll-text', busy: working === 'logs', onSelect: () => { read(speaking[0]); }, ...(speaking.length > 1 ? { menu: choicesOf(speaking, act, read) } : {}) }] : [];
  const held = busy ?? (working && 'Not done yet'), restart: PageHeaderMenuItem[] = !again || !turning[0] ? []
    : [turning.length > 1 ? { id: 'restart', icon: 'rotate-cw', label: 'Restart…', disabled: held, items: choicesOf(turning, act, again) } : { id: 'restart', icon: 'rotate-cw', label: `Restart ${turning[0].ref.name}…`, disabled: held, onSelect: () => { again(turning[0]); } }];
  const reads: PageHeaderMenuItem[] = [
    ...(valueOf(record.notes) ? [{ id: 'notes', icon: 'file-text', label: 'Release notes', onSelect: sheet('notes') } as const] : []),
    ...(hooks ? [{ id: 'hooks', icon: 'workflow', label: 'Hooks', onSelect: sheet('hooks') } as const] : []),
    ...(act.openManifest ? [{ id: 'manifest', icon: 'file-code', label: 'Stored manifest', onSelect: sheet('manifest') } as const] : []),
    ...(deployed && compareLive ? [{ id: 'live', icon: 'file-diff', label: 'Compare with live', onSelect: () => { compareLive(); } } as const] : []),
    ...(act.compareWith ? [{ id: 'other', icon: 'git-compare', label: 'Compare with…', onSelect: act.compareWith } as const] : []),
    ...(act.copyTo ? [{ id: 'copy-to', icon: 'copy', label: 'Copy to…', onSelect: act.copyTo } as const] : []),
    { id: 'record', icon: 'database', label: 'Release record', onSelect: sheet('record') },
  ];
  const disabled = busy ?? (pending ? `${rev(head.number)} has no result` : undefined), noUpgrade = cannotUpgrade(head) ?? disabled;
  const upgrade: PageHeaderCommand[] = goUp ? [{ id: 'upgrade', icon: 'arrow-up', label: newer ? `Upgrade to ${newer.version}…` : 'Upgrade…', disabledReason: noUpgrade, onSelect: () => { goUp(newer); } }] : [];
  const upgradeItem = upgrade.map(({ id, icon, label, onSelect }): PageHeaderMenuItem => ({ id, icon, label, disabled: noUpgrade, onSelect }));
  // Better values are the usual way out of a failure, so that upgrade is in sight, after the way back.
  const failed = head.status === 'Failed', [seen, listed] = failed ? [upgrade, []] : [[], upgradeItem];
  const only = head.status === 'Uninstalled', takeAway = uninstall && ({ id: 'uninstall', icon: 'trash', label: only ? 'Delete history…' : 'Uninstall…', onSelect: uninstall } as const);
  const last: PageHeaderMenuItem[] = takeAway ? [{ ...takeAway, disabled: busy, destructive: true, separatorBefore: true }] : [];
  // A first install without success has nothing to go back to.
  const next: PageHeaderCommand | undefined = takeAway && !back && (failed || isPending(head.status)) ? { ...takeAway, disabledReason: busy } : undefined;
  if (!deployed) return {
    primary: openRun && { id: 'rollout', icon: 'activity', label: 'View rollout', onSelect: openRun },
    danger: next, secondary: [...rollback, ...seen, ...logs, ...(failedHook ? [{ id: 'job', label: `Inspect ${failedHook.ref.kind}`, icon: 'workflow', onSelect: sheet('hooks') } as const] : []),
      ...(install && failed ? [{ id: 'install', label: 'Review new install…', icon: 'plus', onSelect: install } as const] : compare)],
    menu: [...recovery, ...listed, ...restart, ...reads, ...(next ? [] : last)], utility,
  };
  const view: PageHeaderCommand | undefined = openRun && { id: 'rollout', icon: 'activity', label: 'View rollout', onSelect: openRun };
  // The notice offers the way back where the newest revision is proven to be the cause. Where it is deployed and that is not proven, going back is no advice: it stays in the menu.
  const ways = waysOut(facts, act), offered = ways.some(({ id }) => id === 'rollback'), aside = offered ? onOverview : ways.length > 0 && head === deployed;
  const [shown, folded] = aside ? [[], rollback.map(({ id, icon, label, disabledReason, onSelect }): PageHeaderMenuItem => ({ id, icon, label, disabled: disabledReason, onSelect }))] : [rollback, []];
  // A release in trouble has no write as the strongest command.
  const word = valueOf(health)?.word;
  if (head !== deployed || (word !== undefined && word !== 'Ready')) return {
    primary: view, secondary: [...shown, ...seen, ...logs, ...compare], utility,
    menu: [...recovery, ...folded, ...listed, ...restart, ...reads, ...last],
  };
  // The tool that works on it would undo an upgrade beside it, so that one is no button here.
  if (toolOf(manager)) return { primary: view, secondary: [...logs, ...compare], menu: [...upgradeItem, ...restart, ...rollback, ...reads, ...last], utility };
  const leads = newer !== undefined || !view;
  return { primary: leads ? upgrade[0] : view, secondary: [...(leads ? [] : upgrade), ...logs, ...compare], menu: [...restart, ...rollback, ...reads, ...last], utility };
}

type FrameProps = { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly params: Params; readonly tab: ReleaseTab; readonly refreshing?: boolean | undefined; readonly children: ReactNode;
  /** What a press here could not do. */
  readonly fault?: { readonly title: string; readonly dismiss: () => void } | undefined;
  /** The stored text that the parameters ask for (`askedText`), and what came of it. */
  readonly asked?: AskedText | undefined; readonly texts?: Texts | undefined;
};
/** The same header, tabs and sheets for every page of a release, so no page can move them. It fills the box it is given. */
export function ReleaseFrame({ facts, act, params, tab, refreshing, fault, asked, texts = {}, children }: FrameProps) {
  const { connection, release, visual, head, deployed, reading, observedAt, now } = facts;
  const stale = isStale(facts), chip = chipOf(facts), stored = headFace(facts), chart = chartLine(head);
  const commands = commandsOf(facts, act, tab === 'overview');
  const last = useRef(tab);
  useLayoutEffect(() => {
    // The control that opened another tab goes away with its own. Its focus goes on to the tab that is open now.
    if (last.current !== tab && document.activeElement === document.body) document.getElementById(`release-sections-tab-${tab}`)?.focus({ preventScroll: true });
    last.current = tab;
  }, [tab]);
  // The chip can be Helm's own state. Then the fact after it does not say it again.
  const said = chip?.label === stored.label;
  const recovery = recoveryAt(facts, now), managed = managerLine(facts.manager);
  const lines: PageHeaderFact[] = [
    { text: `${rev(head.number)}${said ? '' : ` ${stored.label}`}${deployed && deployed !== head ? ` · ${rev(deployed.number)} last deployed` : ''}`, icon: stored.role === 'error' && !said ? 'status-error' : undefined },
    // Four facts have room, and the last one says from when all of this is. The record card has the others too.
    ...[...(recovery ? [{ text: recovery, icon: 'undo' as const }] : []), ...(chart ? [{ text: chart }] : []), ...(managed ? [{ text: managed, icon: 'git-branch' as const }] : []), ...(release.installedIn ? [{ text: `Runs in ${release.installedIn}` }] : [])].slice(0, 2),
    ...(facts.held ? [{ text: facts.held, icon: 'pin' as const }] : []),
    // Where the objects are not followed, the moment that they are from stands for both.
    ...(reading.state === 'stale' ? [{ text: stale!, icon: 'history' as const }]
      : observedAt && reading.state === 'live' ? [{ text: absolute(observedAt, now), icon: isStateOld(facts) ? 'history' as const : 'clock' as const }] : [reading.state === 'live' ? { text: 'Live' } : { text: clock(reading.at), icon: 'clock' as const }]),
  ];
  const header = <PageHeader title={release.name} tile={releaseTile(connection, visual)} state={chip satisfies PageHeaderState | undefined} facts={lines}
    path={[{ label: 'Helm releases', onSelect: act.openReleases }, { label: connection.label, identity: connection.identity }, { label: release.namespace }, { label: release.name }]}
    commands={{ ...commands, utility: commands.utility && { ...commands.utility, busy: refreshing } }} />;
  return <>
    <ViewFrame label={`${release.name} ${releaseTabs.find(({ id }) => id === tab)!.label}`} header={header} fill={tab === 'resources' || tab === 'topology'} resetKey={tab}
      tabs={<Tabs id="release-sections" label="Release sections" tabs={releaseTabs} selected={tab} onSelect={id => { act.openTab(id as ReleaseTab); }} />}>
      <TabPanel id="release-sections" selected={tab}>{fault ? <Stack gap={16}><Notice tone="error" live="alert" title={fault.title} actions={<Button size="compact" onClick={fault.dismiss}>Dismiss</Button>} />{children}</Stack> : children}</TabPanel>
    </ViewFrame>
    <ReleaseSheets facts={facts} act={act} params={params} asked={asked} texts={texts} />
  </>;
}

/** No release under this name, or no way to say. */
export const MissingRelease = ({ release, state, openReleases, search, retry, signIn, last, uninstall }: {
  /** The run that took the release away, or that does so now. */
  readonly uninstall?: { readonly over: boolean; readonly open: () => void } | undefined;
  /** The newest revision that this page showed, when the release went away under it. */
  readonly last?: Pick<Revision, 'number' | 'status'> | undefined;
  /** Looks for the name in every namespace that the list reads. */
  readonly search?: (() => void) | undefined;
  readonly release: ReleaseName; readonly openReleases: () => void; readonly retry?: (() => void) | undefined; /** Only a new login helps, and `retry` leads to it. */ readonly signIn?: boolean | undefined; readonly state: Unanswered;
}) => <div className={styles.message}>
  {!release.name ? <EmptyState icon="package" title="Choose a release" action={{ label: 'Helm releases', onSelect: openReleases }} />
    : state.state === 'absent' && uninstall ? <EmptyState icon="trash" title={`${release.name} ${uninstall.over ? 'uninstalled' : 'is being uninstalled'}`} hint={`In ${release.namespace}`} action={{ label: 'Open run', onSelect: uninstall.open }} />
    : state.state === 'absent' && last ? <EmptyState icon="search-x" title={`Release ${release.name} not found`} hint={`Last seen ${rev(last.number)} ${last.status}`} action={{ label: 'Helm releases', onSelect: openReleases }} />
    : state.state === 'absent' ? <EmptyState icon="search-x" title={`Release ${release.name} not found`} hint={`In ${release.namespace}`} action={search ? { label: 'Search all releases', onSelect: search } : { label: 'Helm releases', onSelect: openReleases }} />
    : state.state === 'denied' ? <EmptyState icon="lock" title={`No access to ${release.name}`} hint={`Needs ${state.needs}`} action={{ label: 'Helm releases', onSelect: openReleases }} />
    : signIn && retry ? <EmptyState icon="lock" title="Login expired" hint={release.name} action={{ label: 'Sign in', onSelect: retry }} />
    : <EmptyState icon="unplug" title={`${release.name} could not be read`} hint={state.reason} action={retry ? { label: 'Retry', onSelect: retry } : { label: 'Helm releases', onSelect: openReleases }} />}
</div>;

// ---- Record, notes, hooks and manifest ----

const sheetTitles: Record<ReleaseSheet, string> = { record: 'Release record', notes: 'Release notes', hooks: 'Hooks', manifest: 'Stored manifest' };
function ReleaseSheets({ facts, act, params, asked, texts }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly params: Params; readonly asked: AskedText | undefined; readonly texts: Texts }) {
  const sheet = releaseSheets.find(item => item === params.sheet);
  if (!sheet) return null;
  const { release, head, coverage } = facts;
  const of = sheet !== 'manifest' ? rev(head.number) : asked?.chosen ? [asked.before, asked.after].filter(side => side !== undefined).map(rev).join(' → ') : rev(coverage.revision);
  return <Sheet title={sheetTitles[sheet]} meta={`${release.namespace} / ${release.name} · ${of}`} onClose={() => { act.setParams({ sheet: undefined, object: undefined, diff: undefined, at: undefined }); }}>
    {sheet === 'record' ? <RecordSheet facts={facts} /> : sheet === 'notes' ? <NotesSheet facts={facts} /> : sheet === 'hooks' ? <HooksSheet facts={facts} />
      : <ManifestSheet asked={asked} texts={texts} act={act} />}
  </Sheet>;
}
function RecordSheet({ facts }: { readonly facts: ReleaseFacts }) {
  const { connection, head, deployed, record, manager, revisions: { items, missing, omitted }, reading, now } = facts;
  const { firstDeployed, deleted, description } = record;
  return <KeyValue rows={[
    { label: 'Connection', value: <Named identity={connection.identity}>{connection.label}</Named> }, { label: 'Storage', value: record.storage },
    { label: 'Latest', value: `${rev(head.number)} · ${head.status}` },
    ...(head.comment ? [{ label: 'Note', value: head.comment }] : []),
    ...(head.note ? [{ label: 'Message', value: head.note }] : []),
    { label: 'Last deployed', value: deployed ? `${rev(deployed.number)}${deployed.at ? ` · ${when(deployed.at, now)}` : ''}` : 'None' },
    { label: 'First deployed', value: firstDeployed && <When at={firstDeployed} now={now} /> },
    ...(deleted ? [{ label: 'Uninstalled', value: <When at={deleted} now={now} /> }] : []),
    { label: 'Chart', value: chartLine(head) }, { label: 'App version', value: head.app },
    ...(description ? [{ label: 'Description', value: description }] : []),
    ...(record.deprecated ? [{ label: 'Deprecated', value: 'Yes' }] : []),
    { label: 'Revisions', value: [`${amount(items.filter(item => !item.unread).length)} read`, omitted > 0 && `${amount(omitted)} older not read`, missing.length > 0 && `not stored: ${missing.join(', ')}`].filter(Boolean).join(' · ') },
    ...(valueOf(manager) ? [{ label: 'Marked by', value: managerLine(manager) ?? managerWord(manager) }] : []), ...(head.by ? [{ label: 'Stored by', value: makerWord(head.by) }] : []),
    ...(record.more ?? []), { label: 'Record', value: reading.state === 'stale' ? isStale(facts) : reading.state === 'live' ? 'Live' : [clock(reading.at, true), reading.needs && `live needs ${reading.needs}`].filter(Boolean).join(' · ') },
    ...(facts.observedAt ? [{ label: 'Live state', value: <Clock at={facts.observedAt} /> }] : []),
  ]} />;
}
function NotesSheet({ facts: { record: { notes }, release, head } }: { readonly facts: ReleaseFacts }) {
  const value = valueOf(notes);
  if (!value) return <Text tone="muted">No notes</Text>;
  // Charts write notes for a terminal, so they are text and never markup.
  return <Stack gap={12}>
    {(value.cut || value.hidden > 0) && <Stack direction="row" align="center" gap={8}>{value.hidden > 0 && <Masked label="Values withheld" count={value.hidden} />}{value.cut && <Text tone="muted">Truncated</Text>}</Stack>}
    <div className={styles.document}><CodeEditor uri={`helm-notes:/${release.namespace}/${release.name}/${head.number}`} language="text" readOnly wrap value={value.text} accessibleLabel={`Release notes of ${release.name}`} /></div>
  </Stack>;
}
function HooksSheet({ facts: { members, now, coverage } }: { readonly facts: ReleaseFacts }) {
  const hooks = members.filter((item): item is HookMember => item.relation === 'hook');
  return <Stack gap={24}>
    {hooks.length ? hooks.map(hook => <FactsCard key={hook.id} title={hook.ref.name} meta={`${hook.ref.kind} · ${rev(hook.revision)}`}><HookDetails member={hook} now={now} /></FactsCard>)
      : <Text tone="muted">No hooks</Text>}
    {coverage.moreHooks > 0 && <Text tone="muted">{`+${amount(coverage.moreHooks)}`}</Text>}
  </Stack>;
}
export const OpenRun = ({ act }: { readonly act: ReleaseAct }) => act.openRun && <Button size="compact" icon="activity" onClick={act.openRun}>Open run</Button>;
