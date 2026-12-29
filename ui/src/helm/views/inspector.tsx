import { Button, InspectorPanel, KeyValue, Stack, Text, type KeyValueRow } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { apiVersionOf, coverageLine, healthFaceOf, homeOf, managerWord, match, nameOf, valueOf, managerLine, strayLine, type Member, type Neighbour, type ReleaseAct, type ReleaseFacts } from './facts';
import { evidenceOf, glyphOf, isPod, stateOf, releaseAmongOthers } from './objects';
import type { Lost } from './looked';
import { CopyRequest, HookDetails } from './parts';
import { linkTo, nodeRef, Ref } from './refs';
import { chartLine, headFace } from './standing';
import styles from './views.module.css';
import { age, amount, clock, face, rev, when, writeRequest } from './words';

const told = (events: readonly { readonly at: string; readonly reason: string; readonly message?: string | undefined }[]) =>
  events.map(({ at, reason, message }) => `${clock(at)} ${reason}${message ? `: ${message}` : ''}`).join(' · ') || 'None';
type Inspecting = { readonly facts: ReleaseFacts; readonly act: ReleaseAct };

export const lostFace = (lost: Lost) => face('stopped', lost);

/** One object of the release, in the panel of Resources and in the panel of Topology alike. */
export function MemberInspector({ member, facts, act, lost, onClose, children, beside }: Inspecting & { /** What its view knows of it, under the rest. */ readonly beside?: ReactNode; readonly member: Member; /** It is not in the facts any more, and this is how it was. */ readonly lost?: Lost | undefined; readonly onClose?: (() => void) | undefined; readonly children?: ReactNode }) {
  const { ref, live, relation } = member;
  const { now, connection, release } = facts;
  const state = stateOf(member), value = valueOf(live);
  const target = lost ? undefined : act.link.object?.(member);
  const refused = live.state === 'denied' ? live.needs : undefined;
  const problem = value?.problem;
  const owner = member.relation === 'controller' ? facts.members.find(item => item.id === member.owner) : undefined;
  const hook = member.relation === 'hook' ? member.hook : undefined;
  const { openManifest, openObject } = act;
  const rows: KeyValueRow[] = [
    ...(lost ? [{ label: 'Last state', value: state.label }] : []),
    ...(problem?.since ? [{ label: isPod(ref) ? 'Not ready for' : 'For', value: age(problem.since, now) }] : []),
    ...(state.role === 'info' && !lost ? [{ label: 'State', value: state.label }] : []),
    ...(value?.replicas ? [{ label: 'Ready', value: `${value.replicas.ready} of ${value.replicas.desired}` }] : []),
    ...(owner ? [{ label: 'Owner', value: <Ref connection={connection} of={owner.ref} to={act.link.object?.(owner)} /> }] : []), { label: 'Evidence', value: evidenceOf(member, facts) },
    ...(member.relation === 'controller' && member.template ? [{ label: 'Template of', value: rev(member.template) }] : []),
    ...(ref.version === undefined ? [] : [{ label: 'API version', value: apiVersionOf(ref) }]),
    ...(ref.namespace && ref.namespace !== homeOf(release) ? [{ label: 'Namespace', value: ref.namespace }] : []),
    ...(value?.pod ? [{ label: 'Node', value: value.pod.node && <span className={styles.facts}><Ref connection={connection} of={nodeRef(value.pod.node)} to={lost ? undefined : linkTo(act, nodeRef(value.pod.node))} />{value.pod.zone && <Text tone="muted">{value.pod.zone}</Text>}</span> }, { label: 'Restarts', value: value.pod.restarts === undefined ? undefined : `${value.pod.restarts}` }] : []),
    ...(value?.created ? [{ label: 'Created', value: when(value.created, now) }] : []),
    ...(value?.rollout ? [{ label: 'Rollout', value: value.rollout === 'current' ? 'Current' : 'Previous' }] : []),
    ...(value?.facts ?? []),
    ...(value?.events ? [{ label: 'Events', value: match(value.events, { known: told, stale: told, denied: needs => `Needs ${needs}`, absent: ({ reason }) => reason ?? 'None', unknown: reason => reason }) }] : []),
    // Only what is not of the moment of the page says its own.
    ...(hook ? [] : value?.readAt ? [{ label: 'Read', value: clock(value.readAt, true) }] : live.state === 'stale' ? [{ label: 'Last seen', value: clock(live.since, true) }]
      : live.state === 'absent' || (live.state === 'unknown' && live.word) ? [{ label: 'Reason', value: live.reason }].filter(row => row.value) : []),
  ];
  const notice = refused ? { tone: 'warning' as const, title: 'No access', message: `Needs ${refused}` }
    : hook?.status === 'Failed' ? { tone: 'error' as const, title: hook.message ?? 'Failed', message: [hook.reason, hook.exitCode === undefined ? undefined : `exit code ${hook.exitCode}`, hook.attempts && `${hook.attempts} attempts`].filter(Boolean).join(' · ') }
    : problem ? { tone: state.role === 'error' ? 'error' as const : 'warning' as const, title: problem.title, message: problem.message ?? '' }
    : live.state === 'absent' && live.expected ? { tone: 'error' as const, title: 'Missing', message: `In the ${rev(facts.coverage.revision)} manifest` } : undefined;
  return <InspectorPanel title={ref.name} visual={glyphOf(connection, ref)} meta={hook ? `${ref.kind} · Hook` : ref.kind} onClose={onClose} notice={notice}
    status={lost ? lostFace(lost) : state.role === 'info' ? undefined : state}
    primary={target && openObject && { label: `Open ${ref.kind}`, icon: 'arrow-right', onSelect: () => { openObject(member); } }}>
    <KeyValue rows={rows} />
    {children ?? <Stack gap={12}>
      {member.relation === 'hook' ? <HookDetails member={member} now={now} /> : null}
      {((relation === 'manifest' && openManifest) || refused) && <Stack direction="row" gap={8}>
        {relation === 'manifest' && openManifest && <Button size="compact" icon="file-code" onClick={() => { openManifest(member.id); }}>Stored manifest</Button>}
        {refused && act.refresh && <Button size="compact" icon="refresh" onClick={act.refresh}>Retry</Button>}
        {refused && <CopyRequest copy={act.copy} text={writeRequest(connection.label, nameOf(release), refused)} />}
      </Stack>}
    </Stack>}
    {beside}
  </InspectorPanel>;
}

/** One object that another release brought, or nobody that says so. */
export function NeighbourInspector({ neighbour, facts, act, lost, children }: Inspecting & { readonly children?: ReactNode; readonly neighbour: Neighbour; readonly lost?: Lost | undefined }) {
  const { ref, live, of } = neighbour, { connection, release } = facts, value = valueOf(live), { openObject } = act;
  return <InspectorPanel title={ref.name} visual={glyphOf(connection, ref)} meta={ref.kind} status={lost && lostFace(lost)} rows={[
    { label: 'Release', value: of }, { label: lost ? 'Last state' : 'State', value: stateOf(neighbour).label }, ...(ref.namespace && ref.namespace !== homeOf(release) ? [{ label: 'Namespace', value: ref.namespace }] : []), ...(value?.facts ?? []),
  ]} primary={lost ? undefined : act.link.object?.(neighbour) && openObject && { label: `Open ${ref.kind}`, icon: 'arrow-right', onSelect: () => { openObject(neighbour); } }}>{children}</InspectorPanel>;
}

export function ReleaseInspector({ facts, act }: Inspecting) {
  const { connection, release, visual, head, deployed, health, manager } = facts;
  return <InspectorPanel title={release.name} visual={releaseAmongOthers(connection, visual)} meta="Release" status={headFace(facts)} rows={[
    { label: 'Latest', value: `${rev(head.number)} · ${headFace(facts).label}` }, { label: 'Last deployed', value: deployed ? [rev(deployed.number), chartLine(deployed)].filter(Boolean).join(' · ') : 'None' },
    { label: 'Workloads', value: healthFaceOf(health).label }, { label: 'Resources', value: [amount(facts.coverage.manifest), coverageLine(facts)].filter(Boolean).join(' · ') },
    ...(valueOf(manager) ? [{ label: 'Marked by', value: managerLine(manager) ?? managerWord(manager) }] : []), ...(strayLine(manager) ? [{ label: 'Other marks', value: strayLine(manager) }] : []),
  ]}><Stack direction="row"><Button size="compact" icon="database" onClick={() => { act.setParams({ sheet: 'record' }); }}>Release record</Button></Stack></InspectorPanel>;
}
