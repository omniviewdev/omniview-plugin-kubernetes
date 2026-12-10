import { EmptyState, Matrix, Notice, RichSelect, SearchField, SegmentedControl, Select, Text, WorkspaceToolbar } from '@omniviewdev/kit';
import { useConnectionMetadata, type HostRecord, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v1';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { readFact } from '../overview/facts';

import styles from './Permissions.module.css';
import { PermissionMatrix, groupID, permissionHeader } from './PermissionMatrix';
import { readPermissions, type PermissionFilter, type PermissionMode, type PermissionQuery } from './read';
import { usePermissionWindow, type Failure, type ReadWindow } from './usePermissionWindow';

const inventoryKey = 'kubernetes.discovery.inventory_revision';
const noGroups: ReadonlySet<string> = new Set();
const noDirectory: readonly string[] = [];
const allGroups = { value: 'all', label: 'All API groups' };
const declared = { value: 'declared', label: 'Declared', tip: 'Resource patterns named in these rules, including wildcards.' } as const;
const namespacedOptions = [declared, { value: 'all', label: 'Discovered', tip: 'All namespaced resources and subresources advertised by the API server, including those not granted by this Role.' }] as const;
const clusterOptions = [declared, { value: 'all', label: 'Discovered', tip: 'All resources and subresources advertised by the API server, including those not granted by this ClusterRole.' }] as const;
const filters = [
  { value: 'all', label: 'All permission states' }, { value: 'granted', label: 'With grants' }, { value: 'ungranted', label: 'Without grants' },
  { value: 'limited', label: 'Name-limited grants' }, { value: 'available', label: 'Advertised operations' },
] as const;

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  readonly target: ResolvedResourceTarget;
}
function Problem({ problem, partial, retry }: { readonly problem: Failure; readonly partial: boolean; readonly retry: () => void }) {
  switch (problem) {
    case 'denied': return <EmptyState compact icon="lock" title="Permission to read rules denied" />;
    case 'sign-in': return <EmptyState compact icon="lock" title="Sign in to this connection" />;
    case 'changed': return <EmptyState compact icon="shield" title="Rules changed" hint="Refresh this resource." />;
    case 'removed': return <EmptyState compact icon="shield" title="Resource no longer found" hint="Refresh this resource." />;
    case 'limit': return <EmptyState compact icon="shield" title="Permission grid exceeds the result limit" />;
    case 'reset': return <EmptyState compact icon="refresh" title="API discovery changed" action={{ label: 'Refresh results', onSelect: retry }} />;
    case 'failed': return <EmptyState compact icon="shield" title={partial ? 'Some permission targets could not be loaded' : 'Rules unavailable'}
      hint={partial ? 'Showing only the targets read so far.' : undefined} action={{ label: 'Retry', onSelect: retry }} />;
  }
}

function Scoped({ pluginID, record, target, version }: Props & { readonly version: string }) {
  const [mode, setMode] = useState<PermissionMode>('declared');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<PermissionFilter>('all');
  const [group, setGroup] = useState<string>();
  const [collapsed, setCollapsed] = useState(noGroups);
  const [attempt, setAttempt] = useState(0);
  // Enter applies immediately; ordinary typing makes just one target search after the draft settles.
  useEffect(() => {
    if (draft.trim() === search) return;
    const timer = setTimeout(() => setSearch(draft.trim()), 200);
    return () => clearTimeout(timer);
  }, [draft, search]);

  // Retain the same controls and keyboard focus across watch updates; all evidence and cursors are keyed by their actual acquisition.
  const authority = JSON.stringify([target.targetId, target.catalogRevision, version]);
  const [address, setAddress] = useState(() => ({ authority, route: record.route, reference: record.record.reference }));
  if (address.authority !== authority) setAddress({ authority, route: record.route, reference: record.record.reference });
  const read = useCallback<ReadWindow>((query, cursor, folded, signal) => readPermissions(pluginID, address.route, address.reference, query, cursor, folded, signal), [pluginID, address]);
  const metadata = useConnectionMetadata({ pluginID, connectionID: address.route.connection });
  const fact = metadata.supported === true && metadata.snapshot?.connectionID === address.route.connection ? readFact(metadata, inventoryKey) : undefined;
  const digest = fact?.state === 'current' && typeof fact.value === 'string' && fact.value !== '' ? fact.value : undefined;
  const [fence, setFence] = useState(() => ({ authority, expected: digest }));
  if (fence.authority !== authority) setFence({ authority, expected: digest });
  const expected = fence.expected;
  const query = useMemo<PermissionQuery>(() => ({ resourceVersion: version, mode, search, filter, group, domain: 'resources' }), [version, mode, search, filter, group]);
  const selection = JSON.stringify([authority, expected, attempt, mode, search, group, filter]);
  const [revoked, setRevoked] = useState<{ readonly selection?: string; readonly failure: Failure; readonly epoch: number; readonly inventory?: string }>();
  const blocked = revoked?.selection === selection ? revoked : undefined;
  if (revoked?.selection !== undefined && !blocked) setRevoked({ ...revoked, selection: undefined });
  // Both domains observe the same protected object. Losing access in either
  // disqualifies both prefixes and cancels both cursors, even if the next search differs.
  const trust = `${revoked?.epoch ?? 0}:${authority}`;
  const resources = usePermissionWindow(trust, blocked ? undefined : query, expected, attempt, read, permissionHeader, collapsed);
  const last = resources.last?.key.authority === trust ? resources.last.view : undefined;
  const problem = resources.current?.failure;
  const evidence = resources.current?.view?.catalogRevision ?? expected ?? last?.catalogRevision ?? blocked?.inventory;
  if (digest !== undefined && evidence !== undefined && digest !== evidence && (!blocked || blocked.failure === 'reset') && (!problem || problem === 'reset')) setFence({ authority, expected: digest });
  const resourceView = resources.current?.view ?? (!resources.current && last && (expected === undefined || last.catalogRevision === expected) ? last : undefined);
  const hasURLs = resourceView !== undefined && resourceView.urlCount > 0 && resourceView.query.search === search && resourceView.query.filter === filter;
  const urlQuery = useMemo<PermissionQuery | undefined>(() => hasURLs ? { resourceVersion: version, mode: 'declared', domain: 'urls', search, filter } : undefined, [hasURLs, version, search, filter]);
  const urls = usePermissionWindow(trust, blocked ? undefined : urlQuery, urlQuery && resourceView?.catalogRevision, attempt, read, permissionHeader, noGroups);
  // URL grants have their own search and cursor. Changing only the resource group or scope does not reacquire them.
  const oldURLs = urls.last?.key.authority === trust && resourceView?.catalogRevision === urls.last.view?.catalogRevision ? urls.last.view : undefined;
  const urlView = urls.current?.view ?? (!urls.current && (hasURLs || !resources.current) ? oldURLs : undefined);
  const urlProblem = urls.current?.failure;
  const terminal = problem && problem !== 'failed' ? problem : urlProblem && urlProblem !== 'failed' ? urlProblem : undefined;
  if (terminal && !blocked) setRevoked({ selection, failure: terminal, epoch: (revoked?.epoch ?? 0) + 1, inventory: evidence });
  const failure = blocked?.failure ?? terminal ?? problem ?? urlProblem;
  const hide = failure !== undefined && failure !== 'failed';
  const retry = () => { setFence({ authority, expected: digest }); setAttempt(n => n + 1); };
  const unwatched = digest === undefined && (metadata.supported === false || (metadata.supported === true && !metadata.transportAvailable)
    || (metadata.error !== undefined && metadata.error !== null) || (metadata.snapshot !== undefined && metadata.snapshot.connectionID !== address.route.connection)
    || (fact !== undefined && fact.state !== 'loading'));
  const namespaced = address.reference.address.scope.some(part => part.dimension === 'namespace');
  const directory = resourceView?.groups ?? noDirectory;
  const options = useMemo(() => {
    const groups = directory.map(name => ({ value: groupID(name), label: name || '(core)' }));
    if (group !== undefined && !directory.includes(group)) groups.push({ value: groupID(group), label: group || '(core)' });
    return [allGroups, ...groups];
  }, [directory, group]);
  const disclosure = { collapsed: useMemo(() => new Set([...collapsed].map(groupID)), [collapsed]), onToggle: (id: string) => {
    const raw = id.slice(groupID('').length);
    const next = new Set(collapsed);
    if (next.has(raw)) next.delete(raw); else next.add(raw);
    setCollapsed(next);
    resources.fold(next);
  } };
  const narrowed = search !== '' || group !== undefined || filter !== 'all';
  const clear = () => { setDraft(''); setSearch(''); setGroup(undefined); setFilter('all'); };
  const anyRows = !!resourceView?.rows.length || !!urlView?.rows.length;
  const blocking = failure && (hide || !anyRows) ? failure : undefined;
  const showURLs = !blocking && (urlQuery !== undefined || urlView !== undefined) && (!urls.current?.failure || urlView !== undefined);
  const showResources = !blocking && (!showURLs || !!resourceView?.rows.length);
  const empty = resources.current?.view && !resources.current.view.rows.length && !resources.current.view.nextCursor && !failure;
  const onlyURLMatches = showURLs && narrowed && empty;
  // Give a short domain just the height of its rows. When both are long, both keep a scrollable share of the pane.
  const compact = showResources && showURLs && resourceView ? !resourceView.nextCursor && resourceView.rows.length < resourceView.urlCount ? 'resources' : 'urls' : undefined;
  const incomplete = resourceView?.discoveryIncomplete && !hide;
  const snapshot = resourceView && unwatched && !hide;
  return <div className={styles.workspace}>
    <div className={styles.toolbar}>
      <WorkspaceToolbar label="Search and filter permissions">
        <SegmentedControl label="Permission targets" value={mode} options={namespaced ? namespacedOptions : clusterOptions} onValueChange={setMode} />
        <SearchField label="Search API groups, resources and URL paths" placeholder="Search groups, resources, URLs…" value={draft} onValueChange={value => { setDraft(value); if (!value.trim()) setSearch(''); }} onSubmit={() => setSearch(draft.trim())} />
        <RichSelect label="API group" options={options} value={group === undefined ? allGroups.value : groupID(group)} onValueChange={id => setGroup(id === allGroups.value ? undefined : id.slice(groupID('').length))} />
        <Select label="Permission state" width="normal" options={filters} value={filter} onValueChange={value => { const option = filters.find(item => item.value === value); if (option) setFilter(option.value); }} />
      </WorkspaceToolbar>
    </div>
    <div className={styles.panes} data-compact={compact}>
      {blocking && <div className={styles.message}><Problem problem={blocking} partial={false} retry={retry} /></div>}
      {showResources && empty ? <div className={styles.message}><EmptyState compact icon="shield" title={narrowed ? 'No matching resource targets' : mode === 'declared' ? 'No rules' : namespaced ? 'No namespaced resources discovered' : 'No resources discovered'}
        action={narrowed ? { label: 'Clear filters', onSelect: clear } : undefined} /></div> : showResources && <div className={styles.domain}>
        <PermissionMatrix joinedStart query={query} view={resourceView} awaiting={!resources.current} disclosure={disclosure}
          next={!failure && resources.current?.view?.nextCursor ? resources.next : undefined} range={!failure && resources.current?.view ? resources.range : undefined} />
      </div>}
      {showURLs && <div className={styles.domain}><PermissionMatrix joinedStart={!showResources} query={urlQuery ?? urlView!.query} view={urlView} awaiting={!urls.current}
        next={!failure && urls.current?.view?.nextCursor ? urls.next : undefined} /></div>}
    </div>
    {((failure && !blocking) || onlyURLMatches || incomplete || snapshot) && <div className={styles.feedback}>
      {onlyURLMatches && <Text variant="caption">No matching resource targets</Text>}
      {failure && !blocking && <Problem problem={failure} partial retry={retry} />}
      {incomplete && <Notice tone="warning" live="status">API discovery is incomplete. Some resources and operations may be missing.</Notice>}
      {snapshot && <Text variant="caption">Live discovery updates are unavailable. Showing a snapshot.</Text>}
    </div>}
  </div>;
}

export function Permissions({ pluginID, target, record }: Props) {
  if (Matrix.supportsFillViewport !== true || Matrix.supportsActivity !== true || Matrix.supportsViewport !== true || Matrix.notApplicable !== 'not-applicable') return <EmptyState compact icon="shield" title="Update Omniview to view permissions" />;
  const version = record.record.sourceRevision;
  if (!version || !record.record.reference.incarnation) return <EmptyState compact icon="shield" title="Rules unavailable" />;
  const key = JSON.stringify([pluginID, record.route.connection, record.addressKey, record.record.reference.incarnation]);
  return <Scoped key={key} pluginID={pluginID} record={record} target={target} version={version} />;
}
