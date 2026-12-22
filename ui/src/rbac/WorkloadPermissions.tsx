import { Button, EmptyState, IconButton, Matrix, Notice, ResourceChip, ScopePicker, SearchField, SegmentedControl, Text, ValuePicker, WorkspaceToolbar, useScopePicker, type ScopePickerModel, type ScopePickerOption } from '@omniviewdev/kit';
import type { HostRecord, ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { namespaceDefinition } from '../kinds/namespaces/definition';
import { useKindRows } from '../kinds/useKindRows';
import { NAMESPACE_SCOPE, scopeFaceText } from '../sidebar/scope';

import { PermissionFilters } from './PermissionFilters';
import { PermissionMatrix } from './PermissionMatrix';
import { PermissionProblem } from './PermissionProblem';
import styles from './Permissions.module.css';
import { noSelection, type PermissionFilter, type PermissionMode } from './read';
import { usePermissionFrame, usePermissionMetadata } from './usePermissionFrame';
import { groupID, type ReadWindow } from './usePermissionWindow';
import { useRulesRevision } from './useRulesRevision';
import { grantMark, issueText, qualifiedName, roleDirectory } from './workloadEvidence';
import { readWorkloadPermissions, type GrantSource, type RoleSources, type WorkloadContext, type WorkloadQuery, type WorkloadRow, type WorkloadSelection } from './workloadRead';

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

type Subject = 'pod' | 'template' | 'serviceaccount';

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  readonly target: ResolvedResourceTarget;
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
  // A directory that answered without saying it is the whole list (a partial or unknown enumeration) is not one to call a name missing by, and is not on its way either: it is the names that are known.
  const directoryPartial = directoryConnection !== undefined && !directoryFailed && !directory.complete && !directory.refreshing
    && (directory.state.kind === 'loaded' || directory.state.kind === 'empty');
  const pending = !unavailable && (namespaceBounds === undefined || (directoryConnection !== undefined && !directoryFailed && !directoryPartial && !directory.complete));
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
  const note = unavailable || directoryFailed || directoryPartial ? 'Namespace directory unavailable. Showing only known namespaces.'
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

function Scoped({ pluginID, record, target, subject, version, ownNamespace }: Props & { readonly subject: Subject; readonly version: string; readonly ownNamespace: string }) {
  const [cluster, setCluster] = useState(false);
  const [namespaces, setNamespaces] = useState<readonly string[]>(() => [ownNamespace]);
  const [roleIDs, setRoleIDs] = useState<readonly string[]>(noSelection);
  const [mode, setMode] = useState<PermissionMode>('declared');
  const [filters, setFilters] = useState<readonly PermissionFilter[]>(noSelection);
  const [groups, setGroups] = useState<readonly string[]>(noSelection);
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState(noGroups);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const next = draft.trim();
    if (next === search) return;
    const timer = setTimeout(() => setSearch(next), 200);
    return () => clearTimeout(timer);
  }, [draft, search]);

  const { route, record: { reference } } = record;
  const connectionID = route.connection;
  const { generation, inventory } = usePermissionMetadata(pluginID, connectionID);
  const selectionScope = useMemo<WorkloadSelection>(() => cluster ? { scope: 'cluster' }
    : namespaces.length === 0 ? { scope: 'all-namespaces' }
    : namespaces.length === 1 ? { scope: 'namespace', namespace: namespaces[0] }
    : { scope: 'namespaces', namespaces }, [cluster, namespaces]);
  const authority = useMemo(() => JSON.stringify([target.targetId, target.catalogRevision, version, selectionScope]),
    [target.targetId, target.catalogRevision, version, selectionScope]);
  const rules = useRulesRevision({ pluginID, record, version, selection: selectionScope });
  const read: ReadWindow<WorkloadQuery, WorkloadRow, WorkloadContext> = (request, cursor, folded, signal) => readWorkloadPermissions(pluginID, route, reference, request, cursor, folded, signal);
  const query = useMemo<WorkloadQuery>(() => ({ resourceVersion: version, mode, search, groups, filters, sources: roleIDs, domain: 'resources', ...selectionScope }),
    [version, mode, search, groups, filters, roleIDs, selectionScope]);
  const urlQuery = useMemo<WorkloadQuery | undefined>(() => cluster ? { resourceVersion: version, scope: 'cluster', mode: 'declared', search, filters, sources: roleIDs, domain: 'urls' } : undefined,
    [cluster, version, search, filters, roleIDs]);
  // A person's Refresh reads every window again and asks the host to read the review again: the rules are the host's to follow, and this is how a person asks when it does not.
  const refresh = () => {
    setAttempt(count => count + 1);
    rules.refresh();
  };
  const frame = usePermissionFrame({ authority, query, urlQuery, generation, inventory, rules: rules.revision, ruleDelivery: rules.generation, withdrawn: rules.withdrawn, attempt, read, collapsed });
  const { query: shown, resourceView, urlView, failure } = frame;
  const { scope, sources: shownRoles } = shown;
  const blocking = failure && !resourceView?.rows.length && !urlView?.rows.length ? failure : undefined;
  const context = resourceView?.context;
  const sources = context?.sources ?? noSources;
  const roleSources = context?.roleSources ?? noRoleSources;
  const directory = useMemo(() => roleDirectory(sources, roleSources), [sources, roleSources]);
  const selectedRole = shownRoles.length === 1 ? directory.roles.find(role => role.id === shownRoles[0]) : undefined;
  const roleOptions = useMemo(() => {
    const options = directory.roles.map(role => ({ value: role.id, label: role.label }));
    for (const [index, value] of roleIDs.entries()) {
      if (!directory.roles.some(role => role.id === value)) options.push({ value, label: roleIDs.length === 1 ? 'Selected role' : `Selected role ${index + 1}` });
    }
    return options;
  }, [directory.roles, roleIDs]);
  const groupDirectory = resourceView?.groups;

  const namespaceBounds = context?.namespaceBounds;
  const resetScopeFilters = () => {
    setRoleIDs(noSelection);
    setGroups(noSelection);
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
  const { fold } = frame;
  const disclosure = { collapsed: useMemo(() => new Set([...collapsed].map(groupID)), [collapsed]), onToggle: (id: string) => {
    const raw = id.slice(groupID('').length);
    const next = new Set(collapsed);
    if (next.has(raw)) next.delete(raw); else next.add(raw);
    setCollapsed(next);
    fold(next);
  } };
  const issues = context?.issues;
  const incomplete = !!issues?.length;
  const { grants } = directory;
  const renderMark = useCallback((row: WorkloadRow, verb: string) => grantMark(row, verb, grants, scope, incomplete), [grants, scope, incomplete]);
  const scopeLabel = scope === 'namespace' ? `Namespace ${shown.namespace}`
    : scope === 'namespaces' ? `${shown.namespaces.length} selected namespaces`
    : scope === 'cluster' ? 'Cluster' : NAMESPACE_SCOPE.words.all;
  const selection = shownRoles.length > 1 ? ` · ${shownRoles.length} bound roles` : selectedRole ? ` · ${selectedRole.label}` : '';
  const noResources = resourceView && !resourceView.rows.length && !resourceView.nextCursor;
  const showURLs = !blocking && !!urlView;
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
    heldFocus.current = null;
    if (!activeElement || activeElement === body) node.querySelector<HTMLInputElement>('input[type="search"]')?.focus({ preventScroll: true });
  }, [shownResources?.snapshotKey, shownURLs?.snapshotKey]);
  const compact = showResources && showURLs && resourceView ? !resourceView.nextCursor && resourceView.rows.length < resourceView.urlCount ? 'resources' : 'urls' : undefined;
  const narrowed = shownRoles.length > 0 || !!shown.groups?.length || shown.filters.length > 0 || shown.search !== '';
  const clear = () => { setRoleIDs(noSelection); setGroups(noSelection); setFilters(noSelection); setDraft(''); setSearch(''); };
  const snapshot = !blocking && context && !rules.following && !rules.pending;
  const unconfirmed = !blocking && !failure && frame.unconfirmed;

  return <div className={styles.workspace} ref={workspace} onFocusCapture={event => {
    heldFocus.current = event.target instanceof HTMLElement ? event.target : null;
  }}>
    <div className={styles.toolbar}>
      <WorkspaceToolbar label="Workload permission scope" endSizing="remaining" end={context && (
        <ResourceChip kind={subject === 'template' ? 'Pod template service account' : 'Service account'} icon="key-round" mono>
          {qualifiedName(context.serviceAccount)}
        </ResourceChip>
      )}>
        <WorkloadScopeControls pluginID={pluginID} connectionID={connectionID} ownNamespace={ownNamespace} namespaceBounds={namespaceBounds}
          unavailable={!!blocking} chosen={namespaces} cluster={cluster} onChange={changeNamespaces} onCluster={toggleCluster} />
        <SegmentedControl label="Permission targets" value={mode} options={modes} onValueChange={setMode} />
        {(snapshot || unconfirmed) && !failure && <IconButton icon="refresh" label="Refresh grants" onClick={refresh} />}
      </WorkspaceToolbar>
    </div>
    <div className={styles.toolbar}>
      <WorkspaceToolbar label="Search and filter workload permissions">
        <SearchField label="Search API groups, resources and URL paths" placeholder="Search groups, resources, URLs…" value={draft} onValueChange={value => { setDraft(value); if (!value.trim()) setSearch(''); }} onSubmit={() => setSearch(draft.trim())} />
        <PermissionFilters directory={groupDirectory} groups={groups} filters={filters} onGroupsChange={setGroups} onFiltersChange={setFilters} knownGrantsOnly />
        <ValuePicker label="Bound roles" allOption="All bound roles" options={roleOptions} value={roleIDs} onValueChange={next => setRoleIDs(next.length ? next : noSelection)} />
      </WorkspaceToolbar>
    </div>
    <div className={styles.panes} data-compact={compact}>
      {blocking && <div className={styles.message}><PermissionProblem problem={blocking} partial={false} retry={refresh} workload /></div>}
      {showResources && (noResources ? <div className={styles.message}><EmptyState compact icon="shield"
        title={incomplete ? 'No known grants for these targets' : narrowed ? 'No matching permission targets' : shown.mode === 'declared' ? 'No RBAC grants in this scope' : 'No discovered permission targets'}
        action={narrowed ? { label: 'Clear filters', onSelect: clear } : undefined} /></div> : <div className={styles.domain}>
        <PermissionMatrix query={shown} view={resourceView} label={`Resource grants · ${scopeLabel}${selection}`} markSample={grantMarkSample} renderMark={renderMark} awaiting={frame.awaiting} disclosure={disclosure}
          next={frame.resourceNext} range={frame.resourceRange} />
      </div>)}
      {showURLs && <div className={styles.domain}>
        <PermissionMatrix query={urlView.query} view={urlView} label={`Non-resource URL grants · ${scopeLabel}${selection}`} markSample={grantMarkSample} renderMark={renderMark} awaiting={frame.awaiting}
          next={frame.urlNext} />
      </div>}
    </div>
    {((failure && !blocking) || (!blocking && (incomplete || resourceView?.discoveryIncomplete || snapshot || unconfirmed))) && <div className={styles.feedback}>
      {failure && !blocking && <PermissionProblem problem={failure} partial retry={refresh} workload />}
      {!blocking && issues && incomplete && <Notice tone="warning" live="status" title="RBAC data is incomplete"
        details={{ label: 'Unread RBAC data', text: issues.map(issueText).join('; ') }}>Some bindings or roles could not be read. Missing grants are unknown.</Notice>}
      {!blocking && resourceView?.discoveryIncomplete && <Notice tone="warning" live="status">API discovery is incomplete. Some resources and operations may be missing.</Notice>}
      {snapshot && <Text variant="caption" tone="muted">Live permission updates are unavailable. Showing a snapshot.</Text>}
      {unconfirmed && <Notice tone="warning" live="status">These grants could not be confirmed against the current rules. Refresh to read them again.</Notice>}
    </div>}
  </div>;
}

export function WorkloadPermissions({ pluginID, target, record, subject = 'template' }: Props & { readonly subject?: Subject }) {
  if (typeof ScopePicker !== 'function' || typeof useScopePicker !== 'function'
    || Matrix.supportsFillViewport !== true || Matrix.supportsActivity !== true || Matrix.supportsViewport !== true
    || Matrix.supportsStructuredCellDetails !== true || Matrix.notApplicable !== 'not-applicable') {
    return <EmptyState compact icon="shield" title="Update Omniview to view permissions" />;
  }
  const { sourceRevision: version, reference } = record.record;
  const ownNamespace = reference.address.scope.find(part => part.dimension === 'namespace')?.value;
  if (!version || !reference.incarnation || !ownNamespace) return <EmptyState compact icon="shield" title={subject === 'serviceaccount' ? 'Service account permissions unavailable' : 'Workload permissions unavailable'} />;
  const key = JSON.stringify([pluginID, record.route.connection, record.addressKey, reference.incarnation]);
  return <Scoped key={key} pluginID={pluginID} record={record} target={target} subject={subject} version={version} ownNamespace={ownNamespace} />;
}

export function PodPermissions(props: Props) {
  return <WorkloadPermissions {...props} subject="pod" />;
}

export function ServiceAccountPermissions(props: Props) {
  return <WorkloadPermissions {...props} subject="serviceaccount" />;
}
