import { EmptyState, Matrix, Notice, SearchField, SegmentedControl, Text, WorkspaceToolbar } from '@omniviewdev/kit';
import type { HostRecord, ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useState } from 'react';

import { PermissionFilters } from './PermissionFilters';
import { PermissionMatrix } from './PermissionMatrix';
import { PermissionProblem } from './PermissionProblem';
import styles from './Permissions.module.css';
import { noSelection, readPermissions, type PermissionFilter, type PermissionMode, type PermissionQuery } from './read';
import { usePermissionFrame, usePermissionMetadata } from './usePermissionFrame';
import { groupID, type ReadWindow } from './usePermissionWindow';

const noGroups: ReadonlySet<string> = new Set();
const declared = { value: 'declared', label: 'Declared', tip: 'Resource patterns named in these rules, including wildcards.' } as const;
const namespacedOptions = [declared, { value: 'all', label: 'Discovered', tip: 'All namespaced resources and subresources advertised by the API server, including those not granted by this Role.' }] as const;
const clusterOptions = [declared, { value: 'all', label: 'Discovered', tip: 'All resources and subresources advertised by the API server, including those not granted by this ClusterRole.' }] as const;

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  readonly target: ResolvedResourceTarget;
}

function Scoped({ pluginID, record, target, version }: Props & { readonly version: string }) {
  const [mode, setMode] = useState<PermissionMode>('declared');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<readonly PermissionFilter[]>(noSelection);
  const [groups, setGroups] = useState<readonly string[]>(noSelection);
  const [collapsed, setCollapsed] = useState(noGroups);
  const [attempt, setAttempt] = useState(0);
  // Enter applies immediately; ordinary typing makes just one target search after the draft settles.
  useEffect(() => {
    if (draft.trim() === search) return;
    const timer = setTimeout(() => setSearch(draft.trim()), 200);
    return () => clearTimeout(timer);
  }, [draft, search]);

  const authority = useMemo(() => JSON.stringify([target.targetId, target.catalogRevision, version]), [target.targetId, target.catalogRevision, version]);
  const { route, record: { reference } } = record;
  const read: ReadWindow = (request, cursor, folded, signal) => readPermissions(pluginID, route, reference, request, cursor, folded, signal);
  const { generation, inventory, unavailable } = usePermissionMetadata(pluginID, route.connection);
  const query = useMemo<PermissionQuery>(() => ({ resourceVersion: version, mode, search, filters, groups, domain: 'resources' }), [version, mode, search, filters, groups]);
  const urlQuery = useMemo<PermissionQuery>(() => ({ resourceVersion: version, mode: 'declared', domain: 'urls', search, filters }), [version, search, filters]);
  const frame = usePermissionFrame({ authority, query, urlQuery, generation, inventory, attempt, read, collapsed });
  const { resourceView, urlView, failure } = frame;
  const retry = () => setAttempt(n => n + 1);
  const namespaced = reference.address.scope.some(part => part.dimension === 'namespace');
  const { fold } = frame;
  const disclosure = { collapsed: useMemo(() => new Set([...collapsed].map(groupID)), [collapsed]), onToggle: (id: string) => {
    const raw = id.slice(groupID('').length);
    const next = new Set(collapsed);
    if (next.has(raw)) next.delete(raw); else next.add(raw);
    setCollapsed(next);
    fold(next);
  } };
  const shown = frame.query;
  const narrowed = shown.search !== '' || !!shown.groups?.length || shown.filters.length > 0;
  const clear = () => { setDraft(''); setSearch(''); setGroups(noSelection); setFilters(noSelection); };
  const anyRows = !!resourceView?.rows.length || !!urlView?.rows.length;
  const blocking = failure && !anyRows ? failure : undefined;
  const showURLs = !blocking && !!urlView;
  const showResources = !blocking && (!showURLs || !!resourceView?.rows.length);
  const empty = resourceView && !resourceView.rows.length && !resourceView.nextCursor && !failure;
  const onlyURLMatches = showURLs && narrowed && empty;
  // Give a short domain just the height of its rows. When both are long, both keep a scrollable share of the pane.
  const compact = showResources && showURLs && resourceView ? !resourceView.nextCursor && resourceView.rows.length < resourceView.urlCount ? 'resources' : 'urls' : undefined;
  const incomplete = resourceView?.discoveryIncomplete;
  const snapshot = resourceView && unavailable;
  return <div className={styles.workspace}>
    <div className={styles.toolbar}>
      <WorkspaceToolbar label="Search and filter permissions">
        <SegmentedControl label="Permission targets" value={mode} options={namespaced ? namespacedOptions : clusterOptions} onValueChange={setMode} />
        <SearchField label="Search API groups, resources and URL paths" placeholder="Search groups, resources, URLs…" value={draft} onValueChange={value => { setDraft(value); if (!value.trim()) setSearch(''); }} onSubmit={() => setSearch(draft.trim())} />
        <PermissionFilters directory={resourceView?.groups} groups={groups} filters={filters} onGroupsChange={setGroups} onFiltersChange={setFilters} />
      </WorkspaceToolbar>
    </div>
    <div className={styles.panes} data-compact={compact}>
      {blocking && <div className={styles.message}><PermissionProblem problem={blocking} partial={false} retry={retry} /></div>}
      {showResources && empty ? <div className={styles.message}><EmptyState compact icon="shield" title={narrowed ? 'No matching resource targets' : shown.mode === 'declared' ? 'No rules' : namespaced ? 'No namespaced resources discovered' : 'No resources discovered'}
        action={narrowed ? { label: 'Clear filters', onSelect: clear } : undefined} /></div> : showResources && <div className={styles.domain}>
        <PermissionMatrix query={shown} view={resourceView} awaiting={frame.awaiting} disclosure={disclosure}
          next={frame.resourceNext} range={frame.resourceRange} />
      </div>}
      {showURLs && <div className={styles.domain}><PermissionMatrix query={urlView.query} view={urlView} awaiting={frame.awaiting} next={frame.urlNext} /></div>}
    </div>
    {((failure && !blocking) || onlyURLMatches || incomplete || snapshot) && <div className={styles.feedback}>
      {onlyURLMatches && <Text variant="caption">No matching resource targets</Text>}
      {failure && !blocking && <PermissionProblem problem={failure} partial retry={retry} />}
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
