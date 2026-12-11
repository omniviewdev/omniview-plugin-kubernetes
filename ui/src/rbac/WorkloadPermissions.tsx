import { Button, EmptyState, Matrix, Notice, ResourceChip, RichSelect, ScopePicker, SearchField, SegmentedControl, Select, Text, WorkspaceToolbar, useScopePicker, type ScopePickerModel, type ScopePickerOption } from '@omniviewdev/kit';
import { useConnectionMetadata, type HostRecord, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v1';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { namespaceDefinition } from '../kinds/namespaces/definition';
import { useKindRows } from '../kinds/useKindRows';
import { readFact, type Fact } from '../overview/facts';
import { NAMESPACE_SCOPE, scopeFaceText } from '../sidebar/scope';

import { PermissionMatrix } from './PermissionMatrix';
import { PermissionProblem } from './PermissionProblem';
import styles from './Permissions.module.css';
import { permissionFilters, type PermissionFilter, type PermissionMode } from './read';
import { groupID, usePermissionWindow, type ReadWindow } from './usePermissionWindow';
import { grantMark, issueText, qualifiedName, roleDirectory } from './workloadEvidence';
import { readWorkloadPermissions, type GrantSource, type RoleSources, type WorkloadContext, type WorkloadQuery, type WorkloadRow, type WorkloadSelection } from './workloadRead';

const inventoryKey = 'kubernetes.discovery.inventory_revision';
const rbacKey = 'kubernetes.rbac.workload_revision';
const allGroups = { value: 'all', label: 'All API groups' };
const allRoles = { value: 'all', label: 'All bound roles' };
const noGroups: ReadonlySet<string> = new Set();
const noSources: readonly GrantSource[] = [];
const noRoleSources: RoleSources = {};
const noNames: readonly { readonly name: string }[] = [];
const grantMarkSample = [{ icon: true }];
const namespaceStates = {
  available: { role: 'info', word: 'Available' },
  chosen: { role: 'info', word: 'Chosen' },
  missing: { role: 'attention', word: 'Not found' },
} as const;
const namespaceOrder = new Intl.Collator(undefined, { numeric: true });
const modes = [
  { value: 'declared', label: 'Declared', tip: 'Rule targets granted to the service account, including wildcard patterns.' },
  { value: 'all', label: 'Discovered', tip: 'API resources and subresources in scope, including those without a known grant.' },
] as const;

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  readonly target: ResolvedResourceTarget;
  readonly subject?: 'pod' | 'template';
}

function currentRevision(fact: Fact | undefined) {
  return fact?.state === 'current' && typeof fact.value === 'string' && fact.value !== '' ? fact.value : undefined;
}

function WorkloadScopeControls({ pluginID, connectionID, ownNamespace, namespaceBounds, unavailable, chosen, cluster, onChange, onCluster }: {
  readonly pluginID: string;
  readonly connectionID: string;
  readonly ownNamespace: string;
  readonly namespaceBounds: WorkloadContext['namespaceBounds'] | undefined;
  readonly unavailable: boolean;
  readonly chosen: readonly string[];
  readonly cluster: boolean;
  readonly onChange: (names: readonly string[]) => void;
  readonly onCluster: () => void;
}) {
  const [directoryRequested, requestDirectory] = useState(false);
  const directoryConnection = directoryRequested && namespaceBounds === null ? connectionID : undefined;
  const directory = useKindRows(namespaceDefinition, { pluginID, connectionID: directoryConnection });
  const listed = directoryConnection !== undefined && !directory.failure && directory.state.kind === 'loaded' ? directory.rows : noNames;
  const directoryFailed = directoryConnection !== undefined && (directory.failure !== undefined
    || !['loaded', 'empty', 'loading', 'connecting'].includes(directory.state.kind));
  const pending = !unavailable && (namespaceBounds === undefined || (directoryConnection !== undefined && !directoryFailed && !directory.complete));
  const complete = (namespaceBounds !== undefined && namespaceBounds !== null)
    || (directoryConnection !== undefined && !directoryFailed && directory.complete);
  const options = useMemo(() => {
    const names = new Set(namespaceBounds ?? [ownNamespace]);
    for (const { name } of listed) names.add(name);
    const selected = new Set(chosen);
    const options: ScopePickerOption[] = [];
    const add = (name: string, missing: boolean) => {
      const checked = selected.has(name);
      options.push({
        id: name, label: name,
        state: missing ? namespaceStates.missing : checked ? namespaceStates.chosen : namespaceStates.available,
        // Only the explicit All row can broaden a choice to every namespace.
        disabled: checked && chosen.length === 1,
        reason: missing ? 'Not found in this connection.' : undefined,
      });
    };
    for (const name of names) add(name, false);
    for (const name of chosen) if (!names.has(name)) add(name, complete);
    return options.sort((a, b) => namespaceOrder.compare(a.id, b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }, [namespaceBounds, ownNamespace, listed, chosen, complete]);
  const { label, icon, words } = NAMESPACE_SCOPE;
  const note = unavailable || directoryFailed ? 'Namespace directory unavailable. Showing only known namespaces.'
    : pending ? 'Loading available namespaces…' : undefined;
  const picker: ScopePickerModel = {
    title: label, icon, placeholder: words.search, empty: words.empty, options, note,
    many: { all: words.all, chosen, onChange },
  };
  const { triggerProps, popupProps } = useScopePicker(picker, () => requestDirectory(true));
  const face = useMemo(() => scopeFaceText({ kind: 'oneOf', namespaces: chosen }), [chosen]);
  const faceLabel = cluster ? label : chosen.length === 1 ? `Namespace ${face}`
    : chosen.length === 2 && face.includes(', ') ? `${label}: ${face}` : face;
  return <>
    <Button {...triggerProps} size="compact" icon={icon} chevron data-workload-namespace-picker="">
      {faceLabel}
    </Button>
    <Button size="compact" pressed={cluster} onClick={() => { popupProps?.onClose(); onCluster(); }}>Cluster</Button>
    {popupProps && <ScopePicker {...popupProps} />}
  </>;
}

function Scoped({ pluginID, record, target, subject, version, ownNamespace }: Props & { readonly version: string; readonly ownNamespace: string }) {
  const [cluster, setCluster] = useState(false);
  const [namespaces, setNamespaces] = useState<readonly string[]>(() => [ownNamespace]);
  const [source, setSource] = useState<string>();
  const [mode, setMode] = useState<PermissionMode>('declared');
  const [filter, setFilter] = useState<PermissionFilter>('all');
  const [group, setGroup] = useState<string>();
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState(noGroups);
  const [reload, setReload] = useState<{ readonly attempt: number; readonly authority: string; readonly query: WorkloadQuery }>();
  useEffect(() => {
    const next = draft.trim();
    if (next === search) return;
    const timer = setTimeout(() => setSearch(next), 200);
    return () => clearTimeout(timer);
  }, [draft, search]);

  const identity = JSON.stringify([target.targetId, target.catalogRevision, version]);
  const [address, setAddress] = useState(() => ({ identity, route: record.route, reference: record.record.reference }));
  if (address.identity !== identity) setAddress({ identity, route: record.route, reference: record.record.reference });
  const connectionID = address.route.connection;
  const metadata = useConnectionMetadata({ pluginID, connectionID });
  const observed = metadata.supported === true && metadata.snapshot?.connectionID === connectionID ? metadata.snapshot : undefined;
  const inventory = observed && currentRevision(readFact(metadata, inventoryKey));
  const rbacRevision = observed && currentRevision(readFact(metadata, rbacKey));
  const selectionScope = useMemo<WorkloadSelection>(() => cluster ? { scope: 'cluster' }
    : namespaces.length === 0 ? { scope: 'all-namespaces' }
    : namespaces.length === 1 ? { scope: 'namespace', namespace: namespaces[0] }
    : { scope: 'namespaces', namespaces }, [cluster, namespaces]);
  const { scope } = selectionScope;
  // A connection's namespace bounds don't change just because the matrix scope or filters change.
  const admission = `${JSON.stringify([target.targetId, target.catalogRevision, observed?.generation])}\n`;
  const authority = `${admission}${JSON.stringify([version, inventory, rbacRevision, selectionScope])}`;
  const force = reload?.authority === authority ? reload.query : undefined;
  const read = useCallback<ReadWindow<WorkloadQuery, WorkloadRow, WorkloadContext>>((request, cursor, folded, signal) =>
    readWorkloadPermissions(pluginID, address.route, address.reference, request, cursor, folded, signal, cursor === '' && request === force), [pluginID, address, force]);
  const query = useMemo<WorkloadQuery>(() => ({ resourceVersion: version, mode, search, group, filter, source, domain: 'resources', ...selectionScope }),
    [version, mode, search, group, filter, source, selectionScope]);
  const attempt = reload?.attempt ?? 0;
  const refresh = () => setReload(previous => ({ attempt: (previous?.attempt ?? 0) + 1, authority, query }));
  const resources = usePermissionWindow(authority, query, inventory, attempt, read, collapsed);
  const resourceView = resources.current?.view;
  const resourceContext = resourceView?.context;
  const urlCount = scope === 'cluster' ? resourceView?.urlCount ?? 0 : 0;
  const hasURLs = urlCount > 0;
  const urlQuery = useMemo<WorkloadQuery | undefined>(() => hasURLs ? { resourceVersion: version, scope: 'cluster', mode: 'declared', search, filter, source, domain: 'urls' } : undefined,
    [hasURLs, version, search, filter, source]);
  const urlAuthority = JSON.stringify([authority, resourceContext?.rulesRevision]);
  const urls = usePermissionWindow(urlAuthority, urlQuery, resourceView?.catalogRevision, attempt, read, noGroups);
  const urlView = urls.current?.view;
  const resourceProblem = resources.current?.failure;
  const urlProblem = urls.current?.failure;
  const terminal = resourceProblem && resourceProblem !== 'failed' ? resourceProblem : urlProblem && urlProblem !== 'failed' ? urlProblem
    : urlView && urlView.context?.rulesRevision !== resourceContext?.rulesRevision ? 'reset' : undefined;
  const failure = terminal ?? resourceProblem ?? urlProblem;
  const blocking = terminal ?? (failure && !resourceView?.rows.length && !urlView?.rows.length ? failure : undefined);

  // Keep controls usable during a filter read, but never carry grants across a new authority or a refusal.
  const previous = !resources.current && resources.last?.key.authority === authority && !urls.last?.failure ? resources.last.view?.context : undefined;
  const context = blocking ? undefined : resourceContext ?? previous;
  const sources = context?.sources ?? noSources;
  const roleSources = context?.roleSources ?? noRoleSources;
  const directory = useMemo(() => roleDirectory(sources, roleSources), [sources, roleSources]);
  const selectedRole = directory.roles.find(role => role.id === source);
  const roleOptions = useMemo(() => [allRoles, ...directory.roles.map(role => ({ value: `role:${role.id}`, label: role.label })),
    ...(source && !selectedRole ? [{ value: `role:${source}`, label: 'Selected role' }] : []),
  ], [directory, source, selectedRole]);
  const groups = resourceView?.groups;
  const groupOptions = useMemo(() => {
    const options = groups?.map(name => ({ value: groupID(name), label: name || '(core)' })) ?? [];
    if (group !== undefined && !groups?.includes(group)) options.push({ value: groupID(group), label: group || '(core)' });
    return [allGroups, ...options];
  }, [groups, group]);

  const namespaceBounds = !blocking && resources.last?.key.authority.startsWith(admission) ? resources.last.view?.context?.namespaceBounds : undefined;
  const resetScopeFilters = () => {
    setSource(undefined);
    setGroup(undefined);
    setCollapsed(noGroups);
  };
  const changeNamespaces = (names: readonly string[]) => {
    const next = [...names].sort();
    if (!cluster && next.length === namespaces.length && next.every((name, index) => name === namespaces[index])) return;
    setNamespaces(next);
    setCluster(false);
    resetScopeFilters();
  };
  const toggleCluster = () => { setCluster(!cluster); resetScopeFilters(); };
  const { fold } = resources;
  const disclosure = { collapsed: useMemo(() => new Set([...collapsed].map(groupID)), [collapsed]), onToggle: (id: string) => {
    const raw = id.slice(groupID('').length);
    const next = new Set(collapsed);
    if (next.has(raw)) next.delete(raw); else next.add(raw);
    setCollapsed(next);
    fold(next);
  } };
  const issues = resourceContext?.issues;
  const incomplete = !!issues?.length;
  const { grants } = directory;
  const renderMark = useCallback((row: WorkloadRow, verb: string) => grantMark(row, verb, grants, scope, incomplete), [grants, scope, incomplete]);
  const scopeLabel = scope === 'namespace' ? `Namespace ${selectionScope.namespace}`
    : scope === 'namespaces' ? `${namespaces.length} selected namespaces`
    : scope === 'cluster' ? 'Cluster' : NAMESPACE_SCOPE.words.all;
  const selection = selectedRole ? ` · ${selectedRole.label}` : '';
  const noResources = resourceView && !resourceView.rows.length && !resourceView.nextCursor;
  const showURLs = !blocking && urlQuery && (!urlProblem || urlView);
  const showResources = !blocking && (!showURLs || !noResources);
  const shownResources = showResources ? resourceView : undefined;
  const shownURLs = showURLs ? urlView : undefined;

  const workspace = useRef<HTMLDivElement>(null);
  const heldFocus = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = workspace.current;
    const held = heldFocus.current;
    if (!node || !held || held.isConnected) return;
    const { activeElement, body } = node.ownerDocument;
    if (!activeElement || activeElement === body) node.querySelector<HTMLInputElement>('input[type="search"]')?.focus({ preventScroll: true });
  }, [shownResources?.snapshotKey, shownURLs?.snapshotKey]);
  const compact = showResources && showURLs && resourceView ? !resourceView.nextCursor && resourceView.rows.length < urlCount ? 'resources' : 'urls' : undefined;
  const narrowed = source !== undefined || group !== undefined || filter !== 'all' || search !== '';
  const clear = () => { setSource(undefined); setGroup(undefined); setFilter('all'); setDraft(''); setSearch(''); };
  const snapshot = !blocking && resourceContext && (resourceContext.watchIncomplete || ((!rbacRevision || !inventory) && !metadata.isLoading));

  return <div className={styles.workspace} ref={workspace} onFocusCapture={event => {
    heldFocus.current = event.target instanceof HTMLElement ? event.target : null;
  }}>
    <div className={styles.toolbar}>
      <WorkspaceToolbar label="Workload permission scope" end={context && (
        <ResourceChip kind={subject === 'pod' ? 'Service account' : 'Pod template service account'} icon="key-round" mono>
          {qualifiedName(context.serviceAccount)}
        </ResourceChip>
      )}>
        <WorkloadScopeControls pluginID={pluginID} connectionID={connectionID} ownNamespace={ownNamespace} namespaceBounds={namespaceBounds}
          unavailable={!!blocking} chosen={namespaces} cluster={cluster} onChange={changeNamespaces} onCluster={toggleCluster} />
        <SegmentedControl label="Permission targets" value={mode} options={modes} onValueChange={setMode} />
        {snapshot && !failure && <Button size="compact" icon="refresh" onClick={refresh}>Refresh grants</Button>}
      </WorkspaceToolbar>
    </div>
    <div className={styles.toolbar}>
      <WorkspaceToolbar label="Search and filter workload permissions">
        <SearchField label="Search API groups, resources and URL paths" placeholder="Search groups, resources, URLs…" value={draft} onValueChange={value => { setDraft(value); if (!value.trim()) setSearch(''); }} onSubmit={() => setSearch(draft.trim())} />
        <RichSelect label="API group" options={groupOptions} value={group === undefined ? allGroups.value : groupID(group)} onValueChange={id => setGroup(id === allGroups.value ? undefined : id.slice(groupID('').length))} />
        <Select label="Permission state" options={permissionFilters} value={filter} onValueChange={value => { const option = permissionFilters.find(item => item.value === value); if (option) setFilter(option.value); }} />
        <RichSelect label="Bound role" options={roleOptions} value={source === undefined ? allRoles.value : `role:${source}`} onValueChange={id => setSource(id === allRoles.value ? undefined : id.slice('role:'.length))} />
      </WorkspaceToolbar>
    </div>
    <div className={styles.panes} data-compact={compact}>
      {blocking && <div className={styles.message}><PermissionProblem problem={blocking} partial={false} retry={refresh} workload /></div>}
      {showResources && (noResources ? <div className={styles.message}><EmptyState compact icon="shield"
        title={incomplete ? 'No known grants for these targets' : narrowed ? 'No matching permission targets' : mode === 'declared' ? 'No RBAC grants in this scope' : 'No discovered permission targets'}
        action={narrowed ? { label: 'Clear filters', onSelect: clear } : undefined} /></div> : <div className={styles.domain}>
        <PermissionMatrix query={query} view={resourceView} label={`Resource grants · ${scopeLabel}${selection}`} markSample={grantMarkSample} renderMark={renderMark} awaiting={!resources.current} disclosure={disclosure}
          next={!failure && resourceView?.nextCursor ? resources.next : undefined} range={!failure && resourceView ? resources.range : undefined} />
      </div>)}
      {showURLs && <div className={styles.domain}>
        <PermissionMatrix query={urlQuery} view={urlView} label={`Non-resource URL grants · ${scopeLabel}${selection}`} markSample={grantMarkSample} renderMark={renderMark} awaiting={!urls.current}
          next={!failure && urlView?.nextCursor ? urls.next : undefined} />
      </div>}
    </div>
    {((failure && !blocking) || (!blocking && (incomplete || resourceView?.discoveryIncomplete || snapshot))) && <div className={styles.feedback}>
      {failure && !blocking && <PermissionProblem problem={failure} partial retry={refresh} workload />}
      {!blocking && issues && incomplete && <Notice tone="warning" live="status" title="RBAC data is incomplete"
        details={{ label: 'Unread RBAC data', text: issues.map(issueText).join('; ') }}>Some bindings or roles could not be read. Missing grants are unknown.</Notice>}
      {!blocking && resourceView?.discoveryIncomplete && <Notice tone="warning" live="status">API discovery is incomplete. Some resources and operations may be missing.</Notice>}
      {snapshot && <Text variant="caption" tone="muted">Live permission updates are unavailable. Showing a snapshot.</Text>}
    </div>}
  </div>;
}

export function WorkloadPermissions({ pluginID, target, record, subject }: Props) {
  if (typeof ScopePicker !== 'function' || typeof useScopePicker !== 'function'
    || Matrix.supportsFillViewport !== true || Matrix.supportsActivity !== true || Matrix.supportsViewport !== true
    || Matrix.supportsStructuredCellDetails !== true || Matrix.notApplicable !== 'not-applicable') {
    return <EmptyState compact icon="shield" title="Update Omniview to view permissions" />;
  }
  const { sourceRevision: version, reference } = record.record;
  const ownNamespace = reference.address.scope.find(part => part.dimension === 'namespace')?.value;
  if (!version || !reference.incarnation || !ownNamespace) return <EmptyState compact icon="shield" title="Workload permissions unavailable" />;
  const key = JSON.stringify([pluginID, record.route.connection, record.addressKey, reference.incarnation]);
  return <Scoped key={key} pluginID={pluginID} record={record} target={target} subject={subject} version={version} ownNamespace={ownNamespace} />;
}

export function PodPermissions(props: Props) {
  return <WorkloadPermissions {...props} subject="pod" />;
}
