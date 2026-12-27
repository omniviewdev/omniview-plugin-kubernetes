import { Button, DataTable, IconButton, KeyValue, Link, Notice, SectionCard, SectionGrid, Stack, Status, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { AccessCard } from './access';
import { Activity, drawsPods } from './activity';
import { bySeverity, hasState, resourceColumn, stateColumn } from './contents';
import { CredentialsCard } from './credentials';
import { changeRows } from './differences';
import { givingWay, useWidth } from './collection';
import { coverageLine, isUnanswered, managerLine, nameOf, valueOf, whyNot, type HookMember, type Member, type ReleaseAct, type ReleaseFacts, type ReleaseViewProps, type Usage } from './facts';
import { isWorkload, rootOf, templateOf, titleOf, podStatus, podTail, runsPod, stateWidth } from './objects';
import { Age, CopyRequest, FactsCard, HookDetails, Needs, NoContents, PodName, Unknown, Unread, When, Word } from './parts';
import { blockedBy, canWrite, chartLine, isRolling, isRunning, isUnfinished, hooksOf } from './standing';
import { newIn, waysOut } from './wayOut';
import { usageColumns, usageLine } from './usage';
import { VolumesCard } from './volumes';
import { accessRequest, age, amount, clock, hookFace, makerWord, rev, statusProps, when, writeRequest } from './words';

/** Why a rollback and an upgrade cannot start now. Nothing where this place offers neither. `note`: what Helm itself says of the operation. */
export function BlockedNotice({ facts, act, note }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly note?: string | undefined }) {
  const blocked = canWrite(act) ? blockedBy(facts) : undefined;
  if (!blocked) return null;
  const { needs, text } = blocked;
  return <Notice tone="warning" title={text} description={note} actions={<>{!needs && act.recover && <Button size="compact" onClick={act.recover}>Review recovery…</Button>}{needs && <CopyRequest copy={act.copy} text={writeRequest(facts.connection.label, nameOf(facts.release), needs)} />}</>} />;
}

/** What is in the way, from the health that was read last. */
const troubleOf = ({ health }: ReleaseFacts) => { const value = valueOf(health); return value && (['Degraded', 'Missing', 'Not created'].includes(value.word) || (value.word === 'Progressing' && value.problem)) ? value : undefined; };
/** Helm's own sentence stands in the notice about the latest revision. Then no other place repeats it. */
const tellsNote = (facts: ReleaseFacts) => !troubleOf(facts) && (['Failed', 'Unknown state', 'Superseded'].includes(facts.head.status) || (isUnfinished(facts) && valueOf(facts.health)?.word !== 'Ready'));

const LISTED = 3;
/** What a person came for, in the order of what to do about it. Each is one line, and the rest of what is known is its description. */
function Notices({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { head, health, now, drift, members, record, connection } = facts;
  const value = valueOf(health), number = rev(head.number), trouble = troubleOf(facts);
  const failedHook = members.find((item): item is HookMember => item.relation === 'hook' && item.hook.status === 'Failed');
  // Something that the manifest names and that is not there. What the health says of a workload is not said twice.
  const lost = members.filter(item => item.relation === 'manifest' && item.live.state === 'absent' && item.live.expected && !(trouble?.word === 'Missing' && trouble.failing.includes(item.id)));
  const ways = trouble ? waysOut(facts, act) : [], since = trouble && newIn(facts);
  return <>
    {trouble && <Notice key={trouble.word} tone={trouble.word === 'Progressing' ? 'warning' : 'error'} icon={health.state === 'stale' ? 'history' : undefined} live="status" description={trouble.detail}
      title={[trouble.title, trouble.since && age(trouble.since, now), since && `since ${rev(since)}`].filter(Boolean).join(' · ')} actions={ways.length > 0 && <Stack direction="row" align="center" gap={8}>{ways.map(({ id, icon, label, disabledReason, go }) => <Button key={id} size="compact" icon={icon} disabledReason={disabledReason} onClick={go}>{label}</Button>)}</Stack>} />}
    {value?.gaps && <Notice icon="circle-help" title={value.gaps} />}
    {lost.length > 0 && <Notice tone="error" title={`Missing: ${lost.slice(0, LISTED).map(item => titleOf(item.ref)).join(', ')}${lost.length > LISTED ? ` +${amount(lost.length - LISTED)}` : ''}`} />}
    {!trouble && head.status === 'Failed' && <Notice tone="error" live="status" title={`${number} failed`} actions={failedHook && <Button size="compact" icon="workflow" onClick={() => { act.setParams({ sheet: 'hooks' }); }}>Hooks</Button>}>{head.note}</Notice>}
    <BlockedNotice facts={facts} act={act} note={!trouble && isUnfinished(facts) ? head.note : undefined} />
    {!trouble && isUnfinished(facts) && !(canWrite(act) && blockedBy(facts)) && <Notice icon="circle-help" title={`${number} has no result`} description={head.note} />}
    {(head.status === 'Unknown state' || head.status === 'Superseded') && <Notice tone="warning" icon="circle-help" title={head.status === 'Superseded' ? `${number} is superseded, no newer revision` : `${number}: unknown state`}>{head.note}</Notice>}
    {head.status === 'Uninstalled' && <Notice icon="trash" title={['Uninstalled', record.deleted && when(record.deleted, now)].filter(Boolean).join(' · ')} />}
    {health.state === 'denied' && <Needs needs={health.needs} copy={act.copy} text={accessRequest(connection.label, health.needs, 'It shows whether the release is healthy.')} />}
    {drift.map(({ object, path, stored, live }) => {
      const member = members.find(item => item.id === object);
      return <Notice key={`${object}:${path}`} tone="warning" icon="file-diff" title={[member && titleOf(member.ref), `${path.replace(/^spec\./, '')}${stored.masked || live.masked ? ' changed' : `: ${stored.text} → ${live.text}`}`].filter(Boolean).join(' ')}
        actions={act.compareLive && <Button size="compact" icon="file-diff" onClick={() => { act.compareLive?.(); }}>Compare with live</Button>} />;
    })}
    {record.deprecated && <Notice title={['Chart', head.chart, 'is deprecated'].filter(Boolean).join(' ')} />}
  </>;
}

/** The room of the longest state. The name of a Pod gives way before a column goes out of sight, so an unusual state is cut before that. */
const podWidth = (pods: readonly Member[]) => Math.min(164, Math.max(100, ...pods.map(pod => 40 + 7 * podStatus(pod).label.length)));
/** The name of a Pod keeps this much. */
const NAMED = 180, UNNAMED = 150;
/** With what the Pods use there is not always room for the rest. The revision goes first where all have the same, then the age, and the use itself before the state is cut. */
function PodTable({ pods, columns, usage, mixed }: { readonly pods: readonly Member[]; readonly columns: readonly DataTableColumn<Member>[]; readonly usage: Usage | undefined; readonly mixed: boolean }) {
  const [frame, width] = useWidth();
  const shown = useMemo(() => {
    if (!usage) return columns;
    const all = columns.flatMap(column => column.id === 'age' ? [...usageColumns(usage), column] : [column]);
    const gone = givingWay(all, [...(mixed ? [] : ['revision']), 'age', 'cpu', 'memory'], undefined, width === undefined ? undefined : width - (NAMED - UNNAMED));
    return all.filter(({ id }) => !gone.includes(id === 'memory' ? 'cpu' : id));
  }, [columns, mixed, usage, width]);
  return <div ref={frame}><DataTable label="Pods" rows={pods} columns={shown} getRowKey={pod => pod.id} maxHeight={186} /></div>;
}
/** The Pods that were found, or what is known of there being none. While nobody looked, the resources that Helm stored stand alone. */
function Workloads({ facts, act }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const { members, now, health, pods: looked, usage } = facts;
  const pods = useMemo(() => bySeverity(members.filter(runsPod)), [members]);
  const byId = useMemo(() => new Map(members.map(item => [item.id, item])), [members]);
  // A Pod that says the name of its workload needs no column for it.
  const placed = pods.some(pod => !pod.ref.name.startsWith(rootOf(pod, byId).ref.name));
  const templated = pods.some(pod => templateOf(pod, byId));
  const columns = useMemo((): readonly DataTableColumn<Member>[] => [
    { id: 'name', header: 'Pod', fit: 'id', text: pod => pod.ref.name, keepEnd: podTail, cell: pod => <PodName pod={pod} to={act.link.object?.(pod)} /> },
    ...(placed ? [{ id: 'workload', header: 'Workload', fit: 'fixed', width: 112, text: pod => rootOf(pod, byId).ref.name, cell: pod => rootOf(pod, byId).ref.name } satisfies DataTableColumn<Member>] : []),
    { id: 'status', header: 'Status', fit: 'fixed', width: stateWidth(pods, podWidth(pods)), cell: pod => <Word face={podStatus(pod)} /> },
    ...(templated ? [{ id: 'revision', header: 'Rev.', fit: 'fixed', width: 56, cell: pod => { const template = templateOf(pod, byId); return template ? rev(template) : ''; } } satisfies DataTableColumn<Member>] : []),
    { id: 'age', header: 'Age', fit: 'fixed', width: 66, align: 'end', cell: pod => { const at = valueOf(pod.live)?.created; return at ? <Age at={at} now={now} /> : ''; } },
  ], [act, byId, now, placed, pods, templated]);
  const mixed = new Set(pods.map(pod => templateOf(pod, byId))).size > 1;
  const read = valueOf(looked);
  if (pods.length) return <SectionCard title="Pods" count={read?.total ?? pods.length} meta={[usage && usageLine(usage, read?.total ?? pods.length), read?.more && !usage?.together ? `${amount(pods.length)} listed` : '', read?.ended ? `${amount(read.ended)} ended` : ''].filter(Boolean).join(' · ') || undefined}
    actions={read?.gap && <><Unknown word why={whyNot(read.gap)} />{read.gap.state === 'denied' && <CopyRequest copy={act.copy} text={accessRequest(facts.connection.label, read.gap.needs, 'It shows every Pod of the release.')} />}</>}>
    <PodTable pods={pods} columns={columns} usage={usage} mixed={mixed} />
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
  const rows = [...(head.comment ? [{ label: 'Note', value: head.comment }] : []), ...(change ? changeRows(change, chart) : head.change.state === 'absent' && chartLine(head) ? [{ label: 'Chart', value: chart && head.version ? <Link to={chart(head.version)}>{chartLine(head)}</Link> : chartLine(head) }] : []),
    ...hooksOf(facts, head).map(({ name, events, status }) => ({ id: `${name}:${events}`, label: `${events} hook`, value: <Status {...statusProps(hookFace(status))}>{`${name} · ${status}`}</Status> })),
    ...(settled && newer && chart ? [{ label: 'Newer chart', value: <Link to={chart(newer.version)} label={`Chart ${newer.version}`}>{newer.version}</Link> }] : [])];
  return <FactsCard title={change || head.change.state !== 'absent' ? `Changed in ${rev(head.number)}` : `Installed as ${rev(head.number)}`} meta={head.at && when(head.at, now)}>
    {rows.length > 0 && <KeyValue rows={rows} />}
    {!change && head.change.state !== 'absent' && <Unknown word why={head.change.state === 'unknown' ? head.change.reason : undefined} />}
    {change && !rows.length && <Text tone="muted">No changes</Text>}
  </FactsCard>;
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
    ...(managerLine(facts.manager) ? [{ label: 'Marked by', value: managerLine(facts.manager) }] : []), ...(head.by ? [{ label: 'Stored by', value: makerWord(head.by) }] : []),
  ];
  return rows.length ? <FactsCard title="Stored record" meta={record.storage}><KeyValue rows={rows} /></FactsCard> : null;
};

export function Overview({ facts, act }: ReleaseViewProps) {
  const { members, steps, head, health, now, deployed, connection, release } = facts;
  // An install that stopped before it created anything has no Pods and no resources to look at, only the hook that stopped it.
  const stopped = valueOf(health)?.word === 'Not created';
  const failedHook = deployed ? undefined : members.find((item): item is HookMember => item.relation === 'hook' && item.hook.status === 'Failed');
  const moves = isRunning(facts) || isRolling(facts);
  const logs = failedHook?.live.state === 'known' && failedHook.hook.logs.state === 'denied' ? failedHook.hook.logs.needs : undefined;
  return <Stack gap={16}>
    <Notices facts={facts} act={act} />
    {moves && <Activity facts={facts} act={act} />}
    <SectionGrid sections={[
      { id: 'objects', content: <Stack gap={16}>
        {failedHook && <FactsCard title={titleOf(failedHook.ref)}><Stack gap={8}>
          <HookDetails member={failedHook} now={now} />
          {logs && <Stack direction="row"><CopyRequest copy={act.copy} text={accessRequest(connection.label, logs, `The log says why ${titleOf(failedHook.ref)} of ${nameOf(release)} failed.`)} /></Stack>}
        </Stack></FactsCard>}
        {!stopped && <><AccessCard facts={facts} act={act} />{!(moves && drawsPods(members)) && <Workloads facts={facts} act={act} />}<Contents facts={facts} act={act} /></>}
      </Stack> },
      { id: 'change', content: <Stack gap={16}>
        {steps && <FactsCard title={`What ${rev(head.number)} did`} meta={head.at && when(head.at, now)}><Stack gap={8}>
          {steps.map(({ at, face }) => <Status key={at} {...statusProps(face)}>{`${clock(at, true)} · ${face.label}`}</Status>)}
        </Stack></FactsCard>}
        {!stopped && <ChangeCard facts={facts} act={act} />}
        {!stopped && <CredentialsCard facts={facts} act={act} />}
        {!stopped && <VolumesCard facts={facts} act={act} />}
        <RecordCard facts={facts} />
      </Stack> },
    ]} />
  </Stack>;
}
