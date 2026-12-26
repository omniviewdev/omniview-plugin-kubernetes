import { Badge, Button, Chip, IconButton, IdentityCell, InspectorPanel, KeyValue, menuTrigger, MissingValue, PageHeader, ProgressBar, ResourceGlyph, Stack, Status, Text, tip, useMenu, WorkspaceToolbar, type DataTableColumn, type DataViewState, type MenuItem } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { Collection, Totals, type Facet } from '../views/collection';
import { conditionOf } from '../views/conditions';
import type { Params } from '../views/facts';
import { Age, When } from '../views/parts';
import styles from '../views/views.module.css';
import { amount, plural, statusProps } from '../views/words';
import { countWord } from '../grasp';

import { causeFace, faceOf, isFixed, kindWord, loginWord, marksOf, seen, SOURCES_PAGE, stateRank, takesLogin, type Progress, type Source } from './facts';

/** The word for a state without the turning of a refresh, to filter by. */
const stateWord = (row: Source) => faceOf(row).label;
const facets: readonly Facet<Source>[] = [
  { id: 'state', label: 'State', read: stateWord },
  { id: 'kind', label: 'Kind', read: row => kindWord(row.kind) },
  { id: 'login', label: 'Login', read: row => row.login.state === 'helper' ? 'Helper' : loginWord(row.login) },
  { id: 'warning', label: 'Warning', read: row => marksOf(row)[0]?.label ?? 'None' },
];
const pinned = ['state', 'kind', 'login'];
const textIn = (row: Source) => [row.name, seen(row), kindWord(row.kind), stateWord(row)].join(' ');
const keyOf = (row: Source) => row.id;

const PLAIN = 'Stored in plain text';
function LoginCell({ login }: { readonly login: Source['login'] }) {
  if (login.state === 'none') return <MissingValue name="No login" />;
  return <span className={styles.mark}>{login.state === 'refused' ? <Status role="error">Refused</Status> : loginWord(login)}{login.plain && <Badge icon="file-text" tone="warning" label={PLAIN} />}</span>;
}
const Marks = ({ source }: { readonly source: Source }) => <>{marksOf(source).map(({ id, label, icon }) => <Badge key={id} icon={icon} tone="warning" label={label} />)}</>;
function State({ source, going }: { readonly source: Source; readonly going?: string | undefined }) {
  const shown = going && going !== 'running' && going !== 'ok' ? causeFace(going) : faceOf(source, going);
  return <Status {...statusProps(shown)}>{shown.label}</Status>;
}

export type ListAct = {
  readonly setParams: (next: Params) => void; readonly add: () => void; readonly refresh?: ((sources: readonly string[]) => void) | undefined; readonly stop?: (() => void) | undefined;
  readonly test: (row: Source) => void; readonly edit: (row: Source) => void; readonly login: (row: Source) => void; readonly logout: (row: Source) => void; readonly remove: (row: Source) => void; /** Lets the login go to the address that asked for it. */ readonly allow: (row: Source) => void;
  readonly copy: (text: string) => void; readonly charts?: ((row: Source) => void) | undefined;
};
type ListProps = {
  readonly rows: readonly Source[]; readonly complete: boolean; readonly empty: DataViewState; readonly params: Params; readonly now: string; readonly visual: string; readonly place: string;
  readonly progress: Progress | undefined; readonly busy: boolean;
  /** Sources that are asked now, one by one. */
  readonly testing: ReadonlySet<string>; readonly act: ListAct;
};
const DOCKER = 'Docker keeps this login';

function SourcePanel({ row, now, visual, menu, act, going, busy }: Pick<ListProps, 'now' | 'visual' | 'act' | 'busy'> & { readonly row: Source; readonly menu: string; readonly going?: string | undefined }) {
  const { kind, login, tls, charts, checked, fetched, address } = row, shown = faceOf(row, going);
  return <InspectorPanel title={row.name} visual={{ type: visual, fallback: 'database' }} meta={kindWord(kind)} status={shown.role === 'progress' ? { role: 'progress', label: shown.label, motion: shown.motion } : { role: shown.role, label: shown.label }}
    onClose={() => { act.setParams({ source: undefined }); }} menu={{ id: menu, key: row.id }}
    primary={isFixed(row) ? undefined : { label: 'Refresh', icon: 'refresh', busy: going === 'running', disabledReason: busy ? 'Refresh running' : undefined, onSelect: () => { act.refresh?.([row.id]); } }}>
    <Stack gap={12}>
      <KeyValue labelWidth={96} rows={[
        { label: 'Address', wide: true, value: <span className={styles.mark}><span className={styles.code}>{seen(row)}</span><IconButton icon="copy" size="row" label="Copy address" onClick={() => { act.copy(address); }} /></span> },
        { label: 'Charts', value: charts === undefined ? <MissingValue name="Unknown" /> : amount(charts) },
        ...(kind === 'repository' ? [{ label: 'Fetched', value: fetched ? <When at={fetched} now={now} /> : 'Never' }] : []),
        ...(checked && checked !== fetched ? [{ label: 'Last try', value: <When at={checked} now={now} /> }] : []),
        ...(!takesLogin(row) ? [] : [{ label: 'Login', value: <span className={styles.mark}>{login.state === 'refused' ? <Status role="error">Refused</Status> : loginWord(login)}{login.place === 'docker' && <Text tone="muted">Docker</Text>}</span> }]),
        ...(login.shared > 0 && login.state !== 'none' ? [{ label: 'Shared with', value: plural(login.shared, 'source') }] : []),
        ...(login.docker ? [{ label: 'Also used by', value: 'Docker' }] : []),
        ...(login.heldBack ? [{ label: 'Not sent to', wide: true, value: <span className={styles.code}>{login.heldBack}</span> }] : []),
        ...(login.allowed.length > 0 ? [{ label: 'Also sent to', wide: true, value: <Stack gap={4}>{login.allowed.map(one => <span key={one} className={styles.code}>{one}</span>)}</Stack> }] : []),
        ...(tls.ca ? [{ label: 'Authority', value: 'Custom' }] : []), ...(tls.clientCertificate ? [{ label: 'Certificate', value: 'Client certificate' }] : []),
      ]} />
      {(login.plain || marksOf(row).length > 0) && <div className={styles.group}>
        {login.plain && <Chip size="small" tone="warning" icon="file-text">{PLAIN}</Chip>}
        {marksOf(row).map(({ id, label, icon }) => <Chip key={id} size="small" tone="warning" icon={icon}>{label}</Chip>)}
      </div>}
      <div className={styles.group}>
        {!takesLogin(row) ? null : login.state === 'none' || login.state === 'refused' ? <Button size="compact" icon="key-round" onClick={() => { act.login(row); }}>Log in…</Button>
          : <Button size="compact" icon="unplug" disabledReason={login.place === 'docker' ? DOCKER : undefined} onClick={() => { act.logout(row); }}>Log out…</Button>}
        {login.heldBack && <Button size="compact" icon="shield-check" onClick={() => { act.allow(row); }}>Send login…</Button>}
        {act.charts && <Button size="compact" icon="archive" onClick={() => { act.charts?.(row); }}>Show charts</Button>}
      </div>
    </Stack>
  </InspectorPanel>;
}

/** Every source of this machine. It fills the box that it is given. */
export function SourceList({ rows, complete, empty, params, now, visual, place, progress, busy, testing, act }: ListProps) {
  const goingOf = (id: string) => testing.has(id) ? 'running' : progress?.of.get(id);
  /** `inPanel`: beside the buttons of the panel, which are not said twice. */
  const itemsOf = (row: Source, inPanel: boolean): readonly MenuItem[] => {
    const { login } = row, none = login.state === 'none' || login.state === 'refused', fixed = isFixed(row), signs = takesLogin(row);
    return [
      ...(inPanel || fixed ? [] : [{ kind: 'action', id: 'refresh', icon: 'refresh', label: 'Refresh', disabled: busy ? 'Refresh running' : undefined, onSelect: () => { act.refresh?.([row.id]); } } as const]),
      ...(fixed ? [] : [{ kind: 'action', id: 'test', icon: 'circle-check', label: 'Test', onSelect: () => { act.test(row); } } as const]),
      ...(act.charts && !inPanel ? [{ kind: 'action', id: 'charts', icon: 'archive', label: 'Show charts', onSelect: () => { act.charts?.(row); } } as const] : []),
      ...(inPanel ? [] : [{ kind: 'action', id: 'copy', icon: 'copy', label: 'Copy address', onSelect: () => { act.copy(row.address); } } as const]),
      ...(fixed ? [] : [{ kind: 'separator', id: 'change' } as const, { kind: 'action', id: 'edit', icon: 'pencil', label: 'Edit…', onSelect: () => { act.edit(row); } } as const]),
      ...(!signs || (inPanel && none) ? [] : [{ kind: 'action', id: 'login', icon: 'key-round', label: none ? 'Log in…' : 'Change login…', onSelect: () => { act.login(row); } } as const]),
      ...(!signs || login.state === 'none' || (inPanel && !none) ? [] : [{ kind: 'action', id: 'logout', icon: 'unplug', label: 'Log out…', disabled: login.place === 'docker' ? DOCKER : undefined, onSelect: () => { act.logout(row); } } as const]),
      ...(fixed && inPanel ? [] : [{ kind: 'separator', id: 'end' } as const]),
      { kind: 'action', id: 'remove', icon: 'trash', label: 'Remove…', destructive: true, onSelect: () => { act.remove(row); } },
    ];
  };
  const menuFor = (inPanel: boolean) => (key: string | undefined) => { const row = rows.find(item => item.id === key); return row ? itemsOf(row, inPanel) : null; };
  const menu = useMenu(menuFor(false)), more = useMenu(menuFor(true));
  const columns: readonly DataTableColumn<Source>[] = [
    { id: 'name', header: 'Source', fit: 'id', lead: 28, sortKey: row => row.name, text: row => row.name, cell: row => <IdentityCell name={row.name} to={{ page: SOURCES_PAGE, params: { source: row.id } }} lead={<ResourceGlyph type={visual} fallback="database" size={20} tone="blue" />} /> },
    { id: 'state', header: 'State', fit: 'fixed', width: 196, required: true, sortKind: 'number', sortKey: stateRank, cell: row => <State source={row} going={goingOf(row.id)} /> },
    { id: 'charts', header: 'Charts', fit: 'fixed', width: 72, align: 'end', sortKind: 'number', sortKey: row => row.charts, cell: row => row.charts === undefined ? <MissingValue name="Unknown" /> : amount(row.charts) },
    { id: 'fetched', header: 'Fetched', fit: 'fixed', width: 86, sortKey: row => row.fetched ?? row.checked, cell: row => { const at = row.fetched ?? (row.kind === 'registry' ? row.checked : undefined); return at ? <Age at={at} now={now} /> : <MissingValue name="Never" />; } },
    { id: 'login', header: 'Login', fit: 'fixed', width: 128, sortKey: row => loginWord(row.login), cell: row => <LoginCell login={row.login} /> },
    { id: 'marks', header: 'Warnings', fit: 'fixed', width: 86, sortKind: 'number', sortKey: row => -marksOf(row).length, cell: row => <span className={styles.mark}><Marks source={row} /></span> },
    { id: 'kind', header: 'Kind', fit: 'fixed', width: 92, sortKey: row => row.kind, cell: row => kindWord(row.kind) },
    { id: 'address', header: 'Address', fit: 'flex', sortKey: seen, text: seen, cell: row => <span className={styles.code} {...tip(seen(row))}>{seen(row)}</span> },
    { id: 'actions', header: 'Actions', fit: 'fixed', width: 38, hideHeader: true, cell: row => <IconButton label={`Actions for ${row.name}`} icon="ellipsis" size="row" {...menuTrigger(menu, row.id)} /> },
  ];
  const chosen = rows.find(({ id }) => id === params.source);
  const sorted = useMemo(() => [...rows].sort((a, b) => stateRank(a) - stateRank(b)), [rows]);
  const totals = useMemo(() => {
    const failing = rows.filter(row => row.state === 'failing' && row.cause !== 'login'), closed = rows.filter(row => row.state === 'failing' && row.cause === 'login'), stale = rows.filter(row => row.state === 'stale');
    const where = (label: string, of: readonly Source[]) => ({ count: of.length, label, to: { page: SOURCES_PAGE, params: { state: conditionOf(...new Set(of.map(stateWord))) ?? '' } } });
    return [where('failing', failing), where('need a login', closed), where('out of date', stale)];
  }, [rows]);
  const ended = progress ? progress.total - progress.waiting - [...progress.of.values()].filter(state => state === 'running').length : 0;
  const failed = progress ? [...progress.of.values()].filter(state => !['ok', 'running', 'stopped'].includes(state)).length : 0;
  return <>
    <PageHeader title="Chart sources" tile={{ type: visual, icon: 'database', tone: 'blue' }} facts={[{ text: place }]} commands={{
      // Without a source the list itself says how to add one.
      ...(rows.length || empty.kind !== 'empty' ? { primary: { id: 'add', label: 'Add source…', icon: 'plus', onSelect: act.add } } : {}),
      ...(rows.length ? { secondary: [{ id: 'refresh', label: 'Refresh all', icon: 'refresh', busy, onSelect: () => { if (!busy) act.refresh?.([]); } }] } : {}),
    }} />
    <WorkspaceToolbar label="Totals" endSizing="remaining" end={busy && <Stack direction="row" align="center" gap={8} justify="end">
      <div className={styles.progress}><ProgressBar label="Refresh" value={progress?.total ? ended / progress.total * 100 : 'indeterminate'} valueText={progress ? `${ended} of ${progress.total}` : undefined} /></div>
      {progress && <Text tone="muted">{`${amount(ended)} of ${amount(progress.total)}${failed ? ` · ${amount(failed)} failed` : ''}`}</Text>}
      {act.stop && <Button size="compact" icon="square" onClick={act.stop}>Stop</Button>}
    </Stack>}>
      <Totals total={countWord(complete ? 'known' : empty.kind === 'loading' ? 'reading' : 'unread', rows.length, 'source')} items={totals} />
    </WorkspaceToolbar>
    <Collection label="Chart sources" noun="source" plural="sources" searchLabel="Search sources by name or address" params={params} setParams={act.setParams} complete={complete}
      rows={sorted} facets={facets} pinned={pinned} text={textIn} yields={['marks', 'login', 'fetched', 'charts', 'address', 'kind']} empty={empty} status="" holding={{ scope: place }}
      panel={chosen && { label: 'Source details', close: () => { act.setParams({ source: undefined }); }, content: <SourcePanel row={chosen} now={now} visual={visual} menu={more} act={act} going={goingOf(chosen.id)} busy={busy} /> }}
      table={{ columns, getRowKey: keyOf, rowGlyph: 20, onRowActivate: row => { act.setParams({ source: row.id }); }, onRowFocus: row => { if (row && chosen) act.setParams({ source: row.id }); }, rowMenu: menu, rowsAreImmutable: false }} />
  </>;
}
