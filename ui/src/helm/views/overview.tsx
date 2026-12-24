import { Button, DataTable, IconButton, KeyValue, Link, Notice, SectionCard, SectionGrid, Stack, Status, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { bySeverity, hasState, resourceColumn, stateColumn } from './contents';
import { changeRows } from './differences';
import { coverageLine, isUnanswered, nameOf, valueOf, whyNot, type HookMember, type Member, type ReleaseAct, type ReleaseFacts, type ReleaseViewProps } from './facts';
import { isPod, isWorkload, titleOf, podStatus, podTail, stateWidth } from './objects';
import { Age, CopyRequest, HookDetails, Needs, NoContents, PodName, Unknown, Unread, When, Word } from './parts';
import { OpenRun } from './release';
import { blockedBy, canWrite, chartLine, isUnfinished } from './standing';
import { accessRequest, age, amount, clock, hookFace, rev, revRange, statusProps, when, writeRequest } from './words';

/** Why a rollback and an upgrade cannot start now. Nothing where this place offers neither. */
export function BlockedNotice({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const blocked = canWrite(act) ? blockedBy(facts) : undefined;
  if (!blocked) return null;
  const { needs, run, text } = blocked;
  return <Notice tone="warning" title={text} actions={<>{run && <OpenRun act={act} />}{needs && <CopyRequest copy={act.copy} text={writeRequest(facts.connection.label, nameOf(facts.release), needs)} />}</>} />;
}

/** What is in the way, from the health that was read last. */
const troubleOf = ({ health }: ReleaseFacts) => { const value = valueOf(health); return value && (['Degraded', 'Missing', 'Not created'].includes(value.word) || (value.word === 'Progressing' && (value.problem || value.failing.length > 0))) ? value : undefined; };
/** Helm's own sentence stands in the notice about the latest revision. Then no other place repeats it. */
const tellsNote = (facts: ReleaseFacts) => !troubleOf(facts) && (['Failed', 'Unknown state', 'Superseded'].includes(facts.head.status) || (isUnfinished(facts) && valueOf(facts.health)?.word !== 'Ready'));

const LISTED = 3;
/** What a person came for, in the order of what to do about it. Each is one line, and the rest of what is known is its description. */
function Notices({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { head, health, now, drift, members, record, connection } = facts;
  const value = valueOf(health), number = rev(head.number), trouble = troubleOf(facts);
  const first = members.find(item => item.id === value?.failing[0]);
  const failedHook = members.find((item): item is HookMember => item.relation === 'hook' && item.hook.status === 'Failed');
  // Something that the manifest names and that is not there. What the health says of a workload is not said twice.
  const lost = members.filter(item => item.relation === 'manifest' && item.live.state === 'absent' && item.live.expected && !(trouble?.word === 'Missing' && trouble.failing.includes(item.id)));
  const openFirst = first && act.openObject && act.link.object?.(first) ? () => { act.openObject?.(first); } : undefined;
  return <>
    {trouble && <Notice key={trouble.word} tone={trouble.word === 'Progressing' ? 'warning' : 'error'} icon={health.state === 'stale' ? 'history' : undefined} live="status" description={trouble.detail}
      title={[trouble.title, trouble.since && age(trouble.since, now)].filter(Boolean).join(' · ')} actions={openFirst && <Button size="compact" icon="box" onClick={openFirst}>{`Open ${first!.ref.kind}`}</Button>} />}
    {value?.gaps && <Notice icon="circle-help" title={value.gaps} />}
    {lost.length > 0 && <Notice tone="error" title={`Missing: ${lost.slice(0, LISTED).map(item => titleOf(item.ref)).join(', ')}${lost.length > LISTED ? ` +${amount(lost.length - LISTED)}` : ''}`} />}
    {!trouble && head.status === 'Failed' && <Notice tone="error" live="status" title={`${number} failed`} actions={failedHook && <Button size="compact" icon="workflow" onClick={() => { act.setParams({ sheet: 'hooks' }); }}>Hooks</Button>}>{head.note}</Notice>}
    {!trouble && isUnfinished(facts) && <Notice icon="circle-help" title={`${number} has no result`} description={head.note} />}
    {(head.status === 'Unknown state' || head.status === 'Superseded') && <Notice tone="warning" icon="circle-help" title={head.status === 'Superseded' ? `${number} is superseded, no newer revision` : `${number}: unknown state`}>{head.note}</Notice>}
    {head.status === 'Uninstalled' && <Notice icon="trash" title={['Uninstalled', record.deleted && when(record.deleted, now)].filter(Boolean).join(' · ')} />}
    {health.state === 'denied' && <Needs needs={health.needs} copy={act.copy} text={accessRequest(connection.label, health.needs, 'It shows whether the release is healthy.')} />}
    {drift.map(({ object, path, stored, live }) => {
      const member = members.find(item => item.id === object);
      return <Notice key={`${object}:${path}`} tone="warning" icon="file-diff" title={[member && titleOf(member.ref), `${path.replace(/^spec\./, '')}${stored.masked || live.masked ? ' changed' : `: ${stored.text} → ${live.text}`}`].filter(Boolean).join(' ')}
        actions={act.compareLive && <Button size="compact" icon="file-diff" onClick={act.compareLive}>Compare with live</Button>} />;
    })}
    {record.deprecated && <Notice title={['Chart', head.chart, 'is deprecated'].filter(Boolean).join(' ')} />}
  </>;
}

/** What runs a Pod, from the object that the manifest names. */
function rootOf(member: Member, members: ReadonlyMap<string, Member>): Member {
  let at = member;
  while (at.relation === 'controller') { const above = members.get(at.owner); if (!above) return at; at = above; }
  return at;
}
/** The Helm revisions whose Pod template a Pod has: its own, or that of the set that owns it. */
function templateOf(pod: Member, byId: ReadonlyMap<string, Member>) {
  if (pod.relation !== 'controller') return undefined;
  const owner = byId.get(pod.owner);
  return pod.template ?? (owner?.relation === 'controller' ? owner.template : undefined);
}
/** The Pods that were found, or what is known of there being none. While nobody looked, the resources that Helm stored stand alone. */
function Workloads({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { members, now, health, pods: looked } = facts;
  const pods = useMemo(() => bySeverity(members.filter(item => isPod(item.ref))), [members]);
  const byId = useMemo(() => new Map(members.map(item => [item.id, item])), [members]);
  // A Pod that says the name of its workload needs no column for it.
  const placed = pods.some(pod => !pod.ref.name.startsWith(rootOf(pod, byId).ref.name));
  const templated = pods.some(pod => templateOf(pod, byId));
  const columns = useMemo((): readonly DataTableColumn<Member>[] => [
    { id: 'name', header: 'Pod', fit: 'id', text: pod => pod.ref.name, keepEnd: podTail, cell: pod => <PodName pod={pod} to={act.link.object?.(pod)} /> },
    ...(placed ? [{ id: 'workload', header: 'Workload', fit: 'fixed', width: 112, text: pod => rootOf(pod, byId).ref.name, cell: pod => rootOf(pod, byId).ref.name } satisfies DataTableColumn<Member>] : []),
    { id: 'status', header: 'Status', fit: 'fixed', width: stateWidth(pods, 196), cell: pod => <Word face={podStatus(pod)} /> },
    ...(templated ? [{ id: 'revision', header: 'Rev.', fit: 'fixed', width: 72, cell: pod => { const template = templateOf(pod, byId); return template ? revRange(template) : ''; } } satisfies DataTableColumn<Member>] : []),
    { id: 'age', header: 'Age', fit: 'fixed', width: 66, align: 'end', cell: pod => { const at = valueOf(pod.live)?.created; return at ? <Age at={at} now={now} /> : ''; } },
  ], [act, byId, now, placed, pods, templated]);
  const read = valueOf(looked);
  if (pods.length) return <SectionCard title="Pods" count={read?.total ?? pods.length} meta={[read?.more ? `${amount(pods.length)} listed` : '', read?.ended ? `${amount(read.ended)} ended` : ''].filter(Boolean).join(' · ') || undefined}
    actions={read?.gap && <><Unknown word why={whyNot(read.gap)} />{read.gap.state === 'denied' && <CopyRequest copy={act.copy} text={accessRequest(facts.connection.label, read.gap.needs, 'It shows every Pod of the release.')} />}</>}>
    <DataTable label="Pods" rows={pods} columns={columns} getRowKey={pod => pod.id} maxHeight={186} />
  </SectionCard>;
  if (looked.state === 'denied' && health.state !== 'denied') return <Unread title="Pods" why={whyNot(looked)}>
    <CopyRequest copy={act.copy} text={accessRequest(facts.connection.label, looked.needs, 'It shows why the release is not ready.')} /></Unread>;
  // None were found: the state of the release says it, and an empty card would say nothing more.
  return valueOf(health) && valueOf(health)?.word !== 'No workloads' && isUnanswered(looked) && looked.state === 'unknown' ? <Unread title="Pods" why={whyNot(looked)} /> : null;
}

function Contents({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { members, health } = facts;
  const { openManifest } = act;
  const rows = useMemo(() => {
    const stored = bySeverity(members.filter(item => item.relation === 'manifest'));
    // What runs Pods comes first. With a state to go by, what is in trouble does.
    return hasState(stored) ? stored : [...stored.filter(item => isWorkload(item.ref)), ...stored.filter(item => !isWorkload(item.ref))];
  }, [members]);
  const state = hasState(rows);
  const columns = useMemo((): readonly DataTableColumn<Member>[] => [resourceColumn(act, facts.connection), ...(state ? [stateColumn(rows)] : []), ...(openManifest ? [{
    id: 'manifest', header: 'Manifest', fit: 'fixed', width: 40, hideHeader: true,
    cell: item => <IconButton icon="file-code" size="row" label={`Stored manifest of ${titleOf(item.ref)}`} onClick={() => { openManifest(item.id); }} />,
  } satisfies DataTableColumn<Member>] : [])], [act, facts.connection, openManifest, rows, state]);
  if (!members.length) return <NoContents title="Resources" facts={facts} />;
  return <SectionCard title="Resources" count={facts.coverage.manifest} meta={coverageLine(facts) || undefined} actions={<>{health.state === 'unknown' && !health.word && <Unknown word why={health.reason} />}<Button size="row" variant="ghost" onClick={() => { act.openTab('resources'); }}>All resources</Button></>}>
    <DataTable label="Resources in the manifest" rows={rows} columns={columns} getRowKey={item => item.id} maxHeight={240} />
  </SectionCard>;
}

function ChangeCard({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { head, now, newer, deployed, health } = facts;
  if (head.unread) return null;
  const change = valueOf(head.change);
  const settled = head === deployed && valueOf(health)?.word === 'Ready';
  const chart = act.link.chart;
  const rows = [...(change ? changeRows(change, chart) : head.change.state === 'absent' && chartLine(head) ? [{ label: 'Chart', value: chartLine(head) }] : []),
    ...(head.hooks ?? []).map(({ name, events, status }) => ({ id: `${name}:${events}`, label: `${events} hook`, value: <Status {...statusProps(hookFace(status))}>{`${name} · ${status}`}</Status> })),
    ...(settled && newer && chart ? [{ label: 'Newer chart', value: <Link to={chart(newer.version)} label={`Chart ${newer.version}`}>{newer.version}</Link> }] : [])];
  return <SectionCard title={change || head.change.state !== 'absent' ? `Changed in ${rev(head.number)}` : `Installed as ${rev(head.number)}`} meta={head.at && when(head.at, now)} pad={!rows.length}>
    {rows.length > 0 && <KeyValue rows={rows} />}
    {!change && head.change.state !== 'absent' && <Unknown word why={head.change.state === 'unknown' ? head.change.reason : undefined} />}
    {change && !rows.length && <Text tone="muted">No changes</Text>}
  </SectionCard>;
}
function RollbackCard({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { rollback, revisions, head, now } = facts;
  if (!act.rollback || !rollback) return null;
  const target = revisions.items.find(item => item.number === rollback.to);
  const ran = (head.hooks ?? []).filter(hook => hook.status === 'Succeeded').map(hook => hook.name);
  return <SectionCard title={`Rollback to ${rev(rollback.to)}`} meta={target?.at && `Deployed ${when(target.at, now)}`}><Stack gap={8}>
    <KeyValue rows={[...changeRows(rollback.change).filter(row => row.id !== 'app'), ...(ran.length ? [{ label: 'Hooks not undone', value: ran.join(', ') }] : [])]} />
    <BlockedNotice facts={facts} act={act} />
  </Stack></SectionCard>;
}
const RecordCard = ({ facts }: { readonly facts: ReleaseFacts }) => {
  const { record, revisions: { missing, omitted }, head, now } = facts;
  const rows = [
    ...(facts.release.installedIn ? [{ label: 'Runs in', value: facts.release.installedIn }, { label: 'Record in', value: facts.release.namespace }] : []),
    ...(record.also ? [{ label: `Also in ${record.also.storage}`, value: `${rev(record.also.revision)} ${record.also.status}` }] : []),
    ...(head.app ? [{ label: 'App version', value: head.app }] : []),
    ...(record.firstDeployed ? [{ label: 'First deployed', value: <When at={record.firstDeployed} now={now} /> }] : []),
    ...(head.note && !tellsNote(facts) ? [{ label: 'Message', value: head.note }] : []),
    ...(missing.length ? [{ label: 'Not stored', value: missing.join(', ') }] : []), ...(omitted ? [{ label: 'Not read', value: `${amount(omitted)} older` }] : []),
  ];
  return rows.length ? <SectionCard title="Stored record" meta={record.storage}><KeyValue rows={rows} /></SectionCard> : null;
};

export function Overview({ facts, act }: ReleaseViewProps) {
  const { members, steps, head, health, now, deployed, connection, release } = facts;
  // An install that stopped before it created anything has no Pods and no resources to look at, only the hook that stopped it.
  const stopped = valueOf(health)?.word === 'Not created';
  const failedHook = deployed ? undefined : members.find((item): item is HookMember => item.relation === 'hook' && item.hook.status === 'Failed');
  const logs = failedHook?.live.state === 'known' && failedHook.hook.logs.state === 'denied' ? failedHook.hook.logs.needs : undefined;
  return <Stack gap={16}>
    <Notices facts={facts} act={act} />
    <SectionGrid sections={[
      { id: 'objects', content: <Stack gap={16}>
        {failedHook && <SectionCard title={titleOf(failedHook.ref)}><Stack gap={8}>
          <HookDetails member={failedHook} now={now} />
          {logs && <Stack direction="row"><CopyRequest copy={act.copy} text={accessRequest(connection.label, logs, `The log says why ${titleOf(failedHook.ref)} of ${nameOf(release)} failed.`)} /></Stack>}
        </Stack></SectionCard>}
        {!stopped && <><Workloads facts={facts} act={act} /><Contents facts={facts} act={act} /></>}
      </Stack> },
      { id: 'change', content: <Stack gap={16}>
        {steps && <SectionCard title={`What ${rev(head.number)} did`} meta={head.at && when(head.at, now)} pad><Stack gap={8}>
          {steps.map(({ at, face }) => <Status key={at} {...statusProps(face)}>{`${clock(at, true)} · ${face.label}`}</Status>)}
        </Stack></SectionCard>}
        {!stopped && <><ChangeCard facts={facts} act={act} /><RollbackCard facts={facts} act={act} /></>}
        <RecordCard facts={facts} />
      </Stack> },
    ]} />
  </Stack>;
}
