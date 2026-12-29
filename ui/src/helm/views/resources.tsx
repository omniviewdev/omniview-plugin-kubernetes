import { ColumnChooser, IconButton, Link, Stack, Text, useWidth, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useRef } from 'react';

import { Collection, isDrawn, takenBy, useTextScale, type ColumnChoice, type Facet } from './collection';
import { bySeverity, hasState, resourceColumn, stateColumn, useStateRoom } from './contents';
import { apiVersionOf, coverageLine, isUnanswered, whyNot, type Member, type ReleaseFacts, type ReleaseViewProps } from './facts';
import { MemberInspector } from './inspector';
import type { Looked } from './looked';
import { awayOf, evidenceOf, evidenceRoom, INSETS, isIssue, isPast, issueOf, issueRoom, placeOf, stateOf, titleOf } from './objects';
import { NoContents, Unknown } from './parts';
import styles from './views.module.css';
import { amount, relations } from './words';

const facets = (facts: ReleaseFacts, placed: boolean): readonly Facet<Member>[] => [
  ...(hasState(facts.members) ? [{ id: 'attention', label: 'Attention', read: (member: Member) => isIssue(member) ? 'Needs attention' : 'No known issue' }] : []),
  { id: 'relation', label: 'Relation', read: member => relations[member.relation] },
  { id: 'type', label: 'Kind', read: member => member.ref.kind },
  ...(placed ? [{ id: 'place', label: 'Namespace', read: (member: Member) => placeOf(member, facts) }] : []),
];

/** The button at the end of a row, the insets of the table and its scroll bar. */
const BESIDES = 72, RELATION = 150;
export function Resources({ facts, act, params, looked, layout }: ReleaseViewProps & { readonly looked?: Looked | undefined; readonly layout?: ColumnChoice | undefined }) {
  const { members, release, health } = facts;
  const rows = useMemo(() => bySeverity(members), [members]);
  const lost = looked?.lost, seen = lost && looked.object?.relation !== 'neighbour' ? looked.object : undefined;
  const current = seen ?? rows.find(item => item.id === params.on);
  const issues = rows.filter(isIssue).length;
  const state = hasState(members);
  const placed = members.some(member => awayOf(member, facts) !== undefined);
  const scale = useTextScale(), stateSpace = useStateRoom(members), frame = useRef<HTMLDivElement>(null), width = useWidth(frame, 0);
  // The namespace of a row is said once: in its column while that is drawn, else beside the name.
  const column = placed && isDrawn({ id: 'namespace', defaultHidden: true }, layout?.value);
  const others = takenBy([{ id: 'state', width: stateSpace }, ...(placed ? [{ id: 'namespace', width: 112 * scale, defaultHidden: true } as const] : []), { id: 'relation', width: RELATION, defaultHidden: true }, { id: 'source', width: evidenceRoom(scale) }], layout?.value);
  const space = issueRoom(facts, width - others - BESIDES, scale, !column) - INSETS, [columns, labelled] = useMemo(() => [!column, true].map((label): readonly DataTableColumn<Member>[] => [
    resourceColumn(act, facts, scale, label), ...(state ? [stateColumn(stateSpace), { id: 'issue', header: 'Issue', fit: 'flex', text: () => [{ text: ' ', extra: space }], cell: item => { const issue = issueOf(item, facts.now); return issue && <span className={styles.issue}><span className={styles.cut} data-ov-clip="">{issue.text}</span>{issue.age && <Text>{` · ${issue.age}`}</Text>}</span>; } } satisfies DataTableColumn<Member>] : []),
    ...(placed ? [{ id: 'namespace', header: 'Namespace', fit: 'flex', defaultHidden: true, sortKey: item => placeOf(item, facts), text: item => placeOf(item, facts) ?? '', cell: item => placeOf(item, facts) ?? '' } satisfies DataTableColumn<Member>] : []),
    ...(state ? [] : [{ id: 'version', header: 'API version', fit: 'flex', text: item => apiVersionOf(item.ref), cell: item => apiVersionOf(item.ref) } satisfies DataTableColumn<Member>]),
    // The evidence beside it says the same, and the issue needs the room.
    { id: 'relation', header: 'Relation', fit: 'fixed', width: RELATION, defaultHidden: true, sortKey: item => relations[item.relation], cell: item => relations[item.relation] },
    { id: 'source', header: 'Evidence', fit: 'fixed', width: evidenceRoom(scale), sortKey: item => evidenceOf(item, facts), text: item => evidenceOf(item, facts), cell: item => <span className={`${styles.cut} ${styles.cutLine}`} data-ov-clip="">{evidenceOf(item, facts)}</span> },
    { id: 'inspect', header: 'Inspect', fit: 'fixed', width: 40, hideHeader: true,
      cell: item => <IconButton size="row" label={`Inspect ${titleOf(item.ref)}`} icon="panel-right-open" onClick={() => { act.setParams({ on: item.id }); }} /> },
  ]), [act, column, facts, placed, release, scale, space, state, stateSpace]);
  if (!members.length) return <div ref={frame}><NoContents title="Resources" facts={facts} /></div>;
  const close = () => { act.setParams({ on: undefined }); };
  const text = (item: Member) => { const issue = issueOf(item, facts.now); return [item.ref.kind, item.ref.name, placeOf(item, facts), stateOf(item).label, evidenceOf(item, facts), issue?.text, issue?.age].join(' '); };
  return <div ref={frame} className={styles.fill}>
    <Collection label="Release resources" noun="resource" plural="resources" searchLabel="Search resources by kind, name or evidence" params={params} setParams={act.setParams} complete
      rows={rows} facets={facets(facts, placed)} pinned={['attention', 'relation', 'type', 'place']} text={text} yields={['relation', 'namespace', 'source', 'version']} instead={column ? { without: 'namespace', columns: labelled } : undefined}
      status={coverageLine(facts)}
      end={<Stack direction="row" align="center" gap={8}>
        {state && issues > 0 && <Link to={act.link.tab('resources', { attention: 'Needs attention' })}>{`${amount(issues)} ${isPast(rows) ? 'needed attention' : issues === 1 ? 'needs attention' : 'need attention'}`}</Link>}
        {!state && (health.state !== 'unknown' || !health.word) && <Unknown word why={isUnanswered(health) ? whyNot(health) : 'The state in the cluster is not read'} />}
        {layout && <ColumnChooser label="Columns" columns={columns} layout={layout.value} onLayoutChange={layout.onChange} disabledReason={layout.fixed} />}
      </Stack>}
      panel={current && { label: 'Resource details', close, content: <MemberInspector key={lost} member={current} lost={seen && lost} facts={facts} act={act} onClose={close} /> }}
      table={{ columns, layout: layout?.value, onLayoutChange: layout && !layout.fixed ? layout.onChange : undefined, getRowKey: item => item.id, onRowActivate: item => { act.setParams({ on: item.id }); }, onRowFocus: item => { if (item && current && item !== current) act.setParams({ on: item.id }); }, rowsAreImmutable: true }} />
  </div>;
}
