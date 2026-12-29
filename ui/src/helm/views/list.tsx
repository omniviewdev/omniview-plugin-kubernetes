import { Badge, Button, ColumnChooser, IconButton, IdentityCell, InspectorPanel, KeyValue, menuTrigger, MiddleEllipsis, MissingValue, Notice, PageHeader, ResourceGlyph, SearchField, SectionCard, Sheet, Stack, Status, useMenu, WorkspaceToolbar, type DataTableColumn, type DataTableLayout, type DataViewState, type InspectorPanelRow, type LinkTarget } from '@omniviewdev/kit';
import { useMemo, useState, type ReactNode } from 'react';

import { Collection, Totals, type Facet } from './collection';
import { conditionOf } from './conditions';
import { healthFaceOf, healthOf, isUnanswered, managerLine, managerWord, nameOf, valueOf, whyNot, type Connection, type Params, type ReleaseListAct, type ReleaseListFacts, type ReleaseRow, type Unanswered } from './facts';
import { byAttention, chartOf, countReleases, GOING, isGoing, needsLook, NEEDS_LOOK, standing } from './listing';
import { releaseGlyph, releaseTile } from './objects';
import { Age, Clock, Needs, Unknown, Word } from './parts';
import { noUpgradeNow } from './standing';
import styles from './views.module.css';
import { accessRequest, age, amount, clock, face, concernOf, healthRank, helmRank, helmStatuses, isPending, plural, removedFace, rev, runningWord, staleSince, standingFace, statusProps, when } from './words';
import { countWord, emptyState } from '../grasp';

/** The health of a row in words. While the list is old, nothing in it has the look of a verdict. */
const healthIn = (row: ReleaseRow, stale: boolean) => { const shown = healthFaceOf(row.health); return stale && row.health.state === 'known' ? face('stopped', `Was ${shown.label}`) : shown; };
/** What of a list was read at all. A column of one repeated "not read" says less than its absence and one sentence. */
type Read = { readonly health: boolean; readonly manager: boolean; readonly newer: boolean };
/** Where Helm keeps the release, and where its objects are when that is another place. */
const placeIn = ({ namespace, installedIn }: ReleaseRow) => installedIn ? `${namespace} · runs in ${installedIn}` : namespace;
const missing = (row: ReleaseRow, name: string) => <MissingValue name={name} reason={row.unread} />;

/** Helm's status in words. While the list is old, nothing in it turns. */
const faceOf = (row: ReleaseRow, stale = false) => { const shown = standingFace(row.status, row.stuck === true); return stale && shown.role === 'progress' ? face('progress', shown.label) : shown; };
const releaseColumns = (connection: Connection, now: string, link: (row: ReleaseRow) => LinkTarget, read: Read, stale: boolean): readonly DataTableColumn<ReleaseRow>[] => [
  {
    id: 'name', header: 'Release', fit: 'id', lead: 28, sortKey: nameOf, text: row => row.name,
    cell: row => <IdentityCell name={row.name} to={link(row)} lead={<ResourceGlyph {...releaseGlyph(connection, row.visual)} size={20} tone="blue" />} />,
  },
  { id: 'namespace', header: 'Namespace', fit: 'flex', required: true, sortKey: row => row.namespace, text: placeIn, cell: placeIn },
  ...(read.health ? [{ id: 'health', header: 'Health', fit: 'fixed', width: stale ? 172 : 142, required: true, sortKind: 'number', sortKey: row => healthRank(healthOf(row.health)),
    cell: row => { const shown = healthIn(row, stale); return <Status {...statusProps(shown)}>{shown.label}</Status>; } } satisfies DataTableColumn<ReleaseRow>] : []),
  { id: 'status', header: 'Helm status', fit: 'fixed', width: 148, required: true, sortKind: 'number', sortKey: row => helmRank(row.status), cell: row => <Word face={row.removed ? removedFace : faceOf(row, stale)} /> },
  { id: 'revision', header: 'Rev.', fit: 'fixed', width: 62, required: true, align: 'end', sortKind: 'number', sortKey: row => row.revision, cell: row => rev(row.revision) },
  { id: 'updated', header: 'Updated', fit: 'fixed', width: 86, sortKey: row => row.updated, cell: row => row.updated ? <Age at={row.updated} now={now} /> : missing(row, 'No update time') },
  { id: 'chart', header: 'Chart', fit: 'flex', trail: read.newer ? 24 : undefined, sortKey: row => row.chart && chartOf(row), text: chartOf, keepEnd: row => Math.min(chartOf(row).length, 20),
    cell: row => !row.chart ? missing(row, 'No chart') : row.newer ? <span className={styles.mark}><MiddleEllipsis tail={Math.min(chartOf(row).length, 20)}>{chartOf(row)}</MiddleEllipsis><Badge icon="arrow-up" tone="info" label={`Newer: ${row.newer.version}`} /></span> : chartOf(row) },
  { id: 'app', header: 'App version', fit: 'fixed', width: 102, defaultHidden: true, sortKey: row => row.app, cell: row => row.app ?? missing(row, 'No app version in the chart') },
  { id: 'note', header: 'Last message', fit: 'flex', defaultHidden: true, sortKey: row => row.note, text: row => row.note ?? '', cell: row => row.note ?? missing(row, 'No message') },
  ...(read.manager ? [{ id: 'manager', header: 'Marked by', fit: 'flex', text: row => managerLine(row.manager) ?? managerWord(row.manager), sortKey: row => managerWord(row.manager), cell: row => { const manager = valueOf(row.manager); return manager && !manager.tools.length ? <MissingValue name="No marks" /> : manager ? managerLine(row.manager) : <Unknown why={isUnanswered(row.manager) ? whyNot(row.manager) : undefined} />; } } satisfies DataTableColumn<ReleaseRow>] : []),
];
const text = (row: ReleaseRow) => [row.name, row.namespace, row.installedIn, row.status, rev(row.revision), chartOf(row), row.app, row.note].join(' ');

/** A record that was not read has a chart that nobody knows, which is not the same as none. */
const stored = (read: (row: ReleaseRow) => string | undefined) => (row: ReleaseRow) => row.unread ? 'Unknown' : read(row);
const goneRow = (row: ReleaseRow): ReleaseRow => ({ ...row, removed: true });
const facetsOf = ({ rows, namespaces }: ReleaseListFacts, read: Read): readonly Facet<ReleaseRow>[] => [
  { id: 'namespace', label: 'Namespace', read: row => row.namespace, known: namespaces.listed, more: namespaces.limited.map(({ name, access, needs }) => ({
    id: name, label: name, checked: false, note: access === 'by-name' ? 'By name only' : 'No access',
    disabledReason: access === 'by-name' ? 'Open Partial coverage to look one up' : `Needs ${needs}` })) },
  ...(read.health ? [{ id: 'health', label: 'Health', read: (row: ReleaseRow) => healthOf(row.health).word }] : []),
  { id: 'status', label: 'Helm status', aliases: ['State', 'Phase'], read: row => row.status, known: helmStatuses.filter(word => word === 'Failed' || word === 'Deployed' || rows.some(row => row.status === word)) },
  ...(read.manager ? [{ id: 'manager', label: 'Marked by', read: (row: ReleaseRow) => managerWord(row.manager), aliases: ['Flux', 'Argo CD', 'owner'] }] : []),
  { id: 'attention', label: 'Attention', read: row => needsLook(row) ? NEEDS_LOOK : isGoing(row) ? GOING : 'No known issue' },
  { id: 'chart', label: 'Chart', aliases: ['Package'], read: stored(row => row.chart) },
  { id: 'version', label: 'Chart version', read: stored(row => row.version) },
  { id: 'app', label: 'App version', aliases: ['Application version'], read: stored(row => row.app) },
];
const pinned = ['health', 'status', 'namespace', 'manager'];

function NamedLookup({ namespace, lookup, at }: { readonly namespace: string; readonly lookup: NonNullable<ReleaseListAct['lookup']>; readonly at: string }) {
  const [name, setName] = useState('');
  const [asked, setAsked] = useState<string>();
  const found = asked === undefined ? undefined : lookup(namespace, asked);
  const record = found && valueOf(found);
  const ask = () => { setAsked(name.trim() || undefined); };
  return <Stack gap={12}>
    <Stack direction="row" align="center" gap={8}>
      <SearchField label="Exact release name" placeholder="Exact release name" value={name} onValueChange={value => { setName(value); setAsked(undefined); }} onSubmit={ask} />
      <Button onClick={ask} disabledReason={name.trim() ? undefined : 'Enter a name'}>Find release</Button>
    </Stack>
    {record &&
      <KeyValue rows={[{ label: 'Release', value: asked }, { label: 'Record', value: `${rev(record.revision)} · ${record.status}` }, { label: 'Chart', value: record.chart }, { label: 'Health', value: <Unknown word why="Only record read" /> }, { label: 'Read', value: <Clock at={at} /> }]} />}
    {found && !record && <Notice tone="warning" title="Not found" />}
  </Stack>;
}

const askedFor = 'It lists the Helm releases there.';
/** What the list does not hold, and the way to each part of it. */
function CoverageSheet({ facts, act, close }: { readonly facts: ReleaseListFacts; readonly act: ReleaseListAct; readonly close: () => void }) {
  const { connection, namespaces: { listed, limited, narrowed, gaps }, now, reading, state } = facts;
  const at = reading && (reading.state === 'stale' ? reading.since : reading.at);
  return <Sheet title="Coverage" icon="shield" meta={[connection.label, at && clock(at, true)].filter(Boolean).join(' · ')} onClose={close}>
    <Stack gap={16}>
      {state.kind === 'denied' && <Needs needs={state.needs} copy={act.copy} text={accessRequest(connection.label, state.needs, askedFor)} />}
      {narrowed && <Stack gap={8}><KeyValue rows={[{ label: 'Only', value: narrowed.to }]} /><Needs needs={narrowed.needs} copy={act.copy} text={accessRequest(connection.label, narrowed.needs, 'It lists the Helm releases of the whole cluster.')} /></Stack>}
      {gaps && gaps.silent.length > 0 && <KeyValue rows={[{ label: 'Not answered', value: gaps.silent.join(', ') }]} />}
      {gaps?.needs.map(needs => <Needs key={needs} needs={needs} copy={act.copy} text={accessRequest(connection.label, needs, askedFor)} />)}
      {gaps && !gaps.silent.length && !gaps.needs.length && <Unknown word why="Answer incomplete" />}
      {listed && !narrowed && state.kind !== 'denied' && <KeyValue rows={[{ label: plural(listed.length, 'namespace'), value: listed.join(', ') }]} />}
      {limited.map(({ name, access, needs }) => <SectionCard key={name} title={name} level={3} pad meta={access === 'by-name' ? 'By name only' : undefined}>
        {access === 'by-name' && act.lookup ? <NamedLookup namespace={name} lookup={act.lookup} at={at ?? now} />
          : <Needs needs={needs} copy={act.copy} text={accessRequest(connection.label, needs, askedFor)} />}
      </SectionCard>)}
    </Stack>
  </Sheet>;
}

function ReleasePreview({ row, facts, read, menu, open, close }: { readonly row: ReleaseRow; readonly facts: ReleaseListFacts; readonly read: Read; readonly menu: string; readonly open: () => void; readonly close: () => void }) {
  const { connection, now } = facts;
  const health = valueOf(row.health);
  const concern = concernOf(standing(row));
  const notice = health?.title && health.word !== 'Ready' ? { tone: health.word === 'Degraded' ? 'error' as const : 'warning' as const, title: [health.title, health.since && age(health.since, now)].filter(Boolean).join(' · '), message: health.gaps ?? '' }
    : (concern === 'failed' || concern === 'stuck' || (concern === 'running' && isPending(row.status))) && row.note ? { tone: concern === 'failed' ? 'error' as const : 'info' as const, message: row.note } : undefined;
  const rows: InspectorPanelRow[] = [
    { label: 'Helm status', value: `${faceOf(row).label} · ${rev(row.revision)}` },
    ...(row.installedIn ? [{ label: 'Runs in', value: row.installedIn }, { label: 'Record in', value: row.namespace }] : []),
    ...(row.also ? [{ label: `Also in ${row.also.storage}`, value: `${rev(row.also.revision)} ${row.also.status}` }] : []),
    ...(row.lastDeployed ? [{ label: 'Last deployed', value: rev(row.lastDeployed) }] : []),
    ...(row.unread ? [] : [{ label: 'Updated', value: row.updated && when(row.updated, now) }, { label: 'Chart', value: chartOf(row) }, { label: 'App version', value: row.app }]),
    ...(row.unread || (row.health.state !== 'absent' && isUnanswered(row.health)) ? [{ label: 'Unknown', value: row.unread ?? whyNot(row.health as Unanswered) }] : []),
    ...(read.manager ? [{ label: 'Marked by', value: managerLine(row.manager) ?? managerWord(row.manager) }] : []),
  ];
  return <InspectorPanel title={row.name} visual={releaseGlyph(connection, row.visual)} meta={`${connection.label} / ${row.namespace}`} status={read.health ? healthIn(row, facts.reading?.state === 'stale') : faceOf(row)} notice={notice} onClose={close}
    primary={{ label: 'Open release', onSelect: open }} menu={{ id: menu, key: row.key }} rows={rows} />;
}

type ReleaseListProps = {
  readonly facts: ReleaseListFacts; readonly act: ReleaseListAct; readonly params: Params;
  /** The columns a person chose, where the owner of the page can keep them. */
  readonly layout?: { readonly value: DataTableLayout | undefined; readonly onChange: (next: DataTableLayout) => void; /** Why a choice cannot be kept now. */ readonly fixed?: string | undefined } | undefined;
  /** The control of the namespaces that are read, for a place whose window has none. */
  readonly scope?: ReactNode;
  readonly refreshing?: boolean | undefined;
};
/** Every release of one connection. It fills the box it is given. */
export function ReleaseList({ facts, act, params, layout, scope, refreshing }: ReleaseListProps) {
  const [preview, setPreview] = useState<string>();
  const [coverage, setCoverage] = useState(false);
  const { connection, now, state, storage, reading, namespaces, complete } = facts;
  const releases = useMemo(() => [...facts.rows].sort(byAttention), [facts.rows]);
  const health = releases.some(row => row.health.state !== 'unknown'), manager = releases.some(row => row.manager.state !== 'unknown'), newer = releases.some(row => row.newer);
  const stale = reading?.state === 'stale';
  const read = useMemo((): Read => ({ health, manager, newer }), [health, manager, newer]);
  const { link, open, setParams, where, refresh } = act;
  const menu = useMenu(key => {
    const row = releases.find(item => item.key === key);
    if (!row) return null;
    const run = act.openRun?.(row);
    const { chart } = row, { upgrade, uninstall } = act;
    return [
      { kind: 'action', id: 'open', icon: 'package', label: 'Open release', onSelect: () => { open(row); } },
      { kind: 'action', id: 'preview', icon: 'panel-right-open', label: 'Preview', onSelect: () => { setPreview(row.key); } },
      ...(row.status === 'Unreadable' ? [] : [{ kind: 'action', id: 'history', label: 'View history', icon: 'history', onSelect: () => { open(row, 'history'); } } as const]),
      ...(run ? [{ kind: 'action', id: 'rollout', label: 'View rollout', icon: 'activity', onSelect: run } as const] : []),
      ...(upgrade ? [{ kind: 'action', id: 'upgrade', label: row.newer ? `Upgrade to ${row.newer.version}…` : 'Upgrade…', icon: 'arrow-up', disabled: row.removed ? 'Helm does not store it any more.' : noUpgradeNow(row), onSelect: () => { upgrade(row); } } as const] : []),
      ...(chart ? [{ kind: 'action', id: 'chart', icon: 'list-filter', label: `Filter by chart: ${chart}`, onSelect: () => { setParams({ chart: conditionOf(chart) }); } } as const] : []),
      ...(uninstall ? [{ kind: 'separator', id: 'end' } as const, { kind: 'action', id: 'uninstall', label: row.status === 'Uninstalled' ? 'Delete history…' : 'Uninstall…', icon: 'trash', destructive: true, disabled: row.removed ? 'Helm does not store it any more.' : isPending(row.status) && !row.stuck ? runningWord(row.status) : undefined, onSelect: () => { uninstall(row); } } as const] : []),
    ];
  });
  const columns = useMemo((): readonly DataTableColumn<ReleaseRow>[] => [...releaseColumns(connection, now, link, read, stale), {
    id: 'actions', header: 'Actions', fit: 'fixed', width: 38, hideHeader: true,
    cell: row => <IconButton label={`Actions for ${nameOf(row)}`} icon="ellipsis" size="row" {...menuTrigger(menu, row.key)} />,
  }], [menu, connection, now, link, read, stale]);
  const previewed = releases.find(row => row.key === preview);
  const count = countReleases(releases);
  const facets = useMemo(() => facetsOf(facts, read), [facts, read]);
  const since = reading?.state === 'stale' ? staleSince(reading.since, now) : undefined;
  const pending = conditionOf(...new Set(releases.map(row => row.status).filter(isPending)));
  const partial = state.kind === 'denied' || namespaces.limited.length > 0 || namespaces.narrowed !== undefined || namespaces.gaps !== undefined;
  const { listed, gaps } = namespaces;
  const byName = namespaces.limited.filter(item => item.access === 'by-name').length, refused = namespaces.limited.length - byName;
  const empty: DataViewState = state.kind === 'loading' ? { kind: 'loading' }
    : state.kind === 'failed' && state.login ? { kind: 'empty', title: state.message, action: refresh && { label: 'Sign in', onSelect: refresh } }
    : state.kind === 'failed' ? { kind: 'error', message: state.message, onRetry: refresh }
    : state.kind === 'denied' ? { kind: 'empty', title: 'No access', hint: `Needs ${state.needs}`, action: { label: 'Copy request', onSelect: () => { void act.copy(accessRequest(connection.label, state.needs, askedFor)); } } }
    : state.kind === 'ready' && !gaps && !complete ? { kind: 'empty', title: 'Not known', action: refresh && { label: 'Retry', onSelect: refresh } }
    : emptyState(gaps ? 'partly' : 'known', { kind: 'empty', title: !listed ? 'No Helm releases' : `No releases in ${listed.length === 1 ? listed[0] : plural(listed.length, 'namespace')}`, action: act.install && { label: 'Install chart…', onSelect: act.install } }, refresh && { label: 'Retry', onSelect: refresh });
  const close = () => { setPreview(undefined); };
  return <div className={styles.page}>
    <PageHeader title="Helm releases" tile={releaseTile(connection)} stale={since ? { label: since, graceMs: 0 } : undefined}
      facts={[{ text: connection.label, identity: connection.identity }, ...(storage === 'Secrets' ? [] : [{ text: storage }]),
        ...(since ? [{ text: since, icon: 'history' as const }] : reading?.state === 'live' ? [{ text: 'Live' }] : reading?.state === 'read' ? [{ text: clock(reading.at), icon: 'clock' as const }] : [])]}
      commands={{
        primary: act.install && { id: 'install', label: 'Install chart…', icon: 'plus', onSelect: act.install },
        utility: refresh && { id: 'refresh', label: 'Refresh releases', onSelect: refresh, busy: refreshing },
      }} />
    {state.kind === 'failed' && releases.length > 0 && <Notice tone="warning" live="status" title={state.message.replace(/\.$/, '')} actions={refresh && <Button size="compact" icon="refresh" onClick={refresh}>Retry</Button>} />}
    <WorkspaceToolbar label="Totals" end={<Stack direction="row" align="center" gap={8}>
      {scope}
      {partial && <Button variant="ghost" size="compact" icon="triangle-alert" onClick={() => { setCoverage(true); }}>Partial coverage</Button>}
    </Stack>}>
      <Totals total={countWord(state.kind === 'loading' ? 'reading' : state.kind === 'failed' ? 'unread' : state.kind === 'denied' ? 'denied' : partial || !complete ? 'partly' : 'known', count.total, 'release')} items={[
        ...(read.health ? [{ count: count.missing, label: 'missing', to: where({ health: 'Missing' }) }, { count: count.degraded, label: 'degraded', to: where({ health: 'Degraded' }) }] : []), { count: count.failed, label: 'failed', to: where({ status: 'Failed' }) },
        { count: count.stuck, label: 'stuck', to: where({ status: pending, attention: conditionOf(NEEDS_LOOK) }) }, { count: count.running, label: 'running', to: where({ attention: conditionOf(GOING) }) }, { count: count.unreadable, label: 'unreadable', to: where({ status: 'Unreadable' }) },
        ...(read.health ? [{ count: count.unobserved, label: 'unknown', to: where({ health: 'Unknown' }) }] : []),
      ]} />
    </WorkspaceToolbar>
    <Collection label="Helm releases" noun="release" plural="releases" searchLabel="Search releases by name, namespace, chart or message" params={params} setParams={setParams} complete={complete}
      rows={releases} facets={facets} pinned={pinned} text={text} yields={['updated', 'chart', 'manager', 'app', 'note']} empty={empty}
      holding={{ scope: listed?.join(',') ?? '', gone: complete ? goneRow : undefined }}
      status={[namespaces.narrowed && `${namespaces.narrowed.to} only`, gaps && 'Incomplete', byName > 0 && `${byName} by name only`, refused > 0 && `${refused} no access`, count.awaited > 0 && `${amount(count.awaited)} loading`, count.unread > 0 && `${amount(count.unread)} unknown`,
        reading?.state === 'read' && reading.needs && `Live needs ${reading.needs}`, state.kind === 'ready' && releases.length > 0 && !read.health && 'Health unknown'].filter(Boolean).join(' · ')}
      panel={previewed && { label: 'Release preview', close, content: <ReleasePreview row={previewed} facts={facts} read={read} menu={menu} open={() => { open(previewed); }} close={close} /> }}
      table={{ columns, getRowKey: row => row.key, rowGlyph: 20, layout: layout?.value, onLayoutChange: layout && !layout.fixed ? layout.onChange : undefined,
        onRowActivate: row => { open(row); }, onRowFocus: row => { if (row && preview) setPreview(row.key); }, rowMenu: menu, rowsAreImmutable: true }}
      end={<Stack direction="row" align="center" gap={8}>
        {params.sort && <Button variant="ghost" size="compact" onClick={() => { setParams({ sort: undefined }); }}>Attention first</Button>}
        {layout && <ColumnChooser label="Columns" columns={columns} layout={layout.value} onLayoutChange={layout.onChange} disabledReason={layout.fixed} />}
      </Stack>} />
    {coverage && <CoverageSheet facts={facts} act={act} close={() => { setCoverage(false); }} />}
  </div>;
}
