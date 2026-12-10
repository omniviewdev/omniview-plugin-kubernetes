import { Button, EmptyState, Matrix, Notice, ProgressBar, SegmentedControl, Stack, Text, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import { parseAppError, typeVisualKey, useConnectionMetadata, type HostRecord, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v1';
import { memo, useEffect, useMemo, useState } from 'react';

import { PROVIDER } from '../kinds/definition';
import { readFact } from '../overview/facts';

import { readPermissions, TARGETS_PER_PAGE, type PermissionGrid, type PermissionMode, type PermissionRow } from './read';

const COLUMNS = 16;
const inventoryKey = 'kubernetes.discovery.inventory_revision';
const granted: MatrixMark = { icon: 'check', tone: 'success', label: 'Granted by these rules' };
const notAdvertised = '; the API does not advertise this operation';
const grantedNotAdvertised: MatrixMark = { icon: 'circle-minus', tone: 'muted', label: granted.label + notAdvertised };
const unknown: MatrixMark = { text: '?', tone: 'muted', label: 'No grant from these rules; applicability unknown' };
const unknownURL: MatrixMark = { ...unknown, label: 'No grant from these rules; discovery does not list non-resource URL operations' };
const noRows: readonly PermissionRow[] = [];
const noColumns: readonly string[] = [];
const declared = { value: 'declared', label: 'Declared', tip: 'Resource patterns named in these rules, including wildcards.' } as const;
const namespacedOptions = [declared, { value: 'all', label: 'Discovered', tip: 'All namespaced resources and subresources advertised by the API server, including those not granted by this Role.' }] as const;
const clusterOptions = [declared, { value: 'all', label: 'Discovered', tip: 'All resources and subresources advertised by the API server, including those not granted by this ClusterRole.' }] as const;

function header({ id, group, resource, nonResourceURL }: PermissionRow): MatrixHeader {
  if (nonResourceURL !== '') return { id, label: nonResourceURL, visual: { fallback: 'globe' } };
  const slash = resource.indexOf('/');
  const parent = slash === -1 ? resource : resource.slice(0, slash);
  return {
    id, label: resource, group: { id: `group:${group}`, label: group || '(core)' },
    visual: parent === '*' || group === '*' ? { fallback: 'layers' } : { type: typeVisualKey(PROVIDER, `k8s:${group}/${parent}`), fallback: 'box' },
  };
}

// Index only the visible targets. The backend has already resolved every grant;
// a cell does one row lookup and reads the exact verb, including unusual keys.
function targetPage(targets: readonly PermissionRow[], first: number) {
  const rows: MatrixHeader[] = [];
  const byID = new Map<string, PermissionRow>();
  const end = Math.min(first + TARGETS_PER_PAGE, targets.length);
  for (let i = first; i < end; i++) {
    const row = targets[i];
    rows.push(header(row));
    byID.set(row.id, row);
  }
  return {
    rows,
    cell: (id: string, verb: string): MatrixMark | typeof Matrix.notApplicable | null => {
      const row = byID.get(id)!;
      const operation = Object.hasOwn(row.operations, verb) ? row.operations[verb] : undefined;
      if (!Object.hasOwn(row.cells, verb)) {
        if (operation === 'not-served') return Matrix.notApplicable;
        if (operation === 'served') return null;
        return row.nonResourceURL ? unknownURL : unknown;
      }
      const names = row.cells[verb];
      if (names === null) return operation === 'not-served' ? grantedNotAdvertised : granted;
      const count = names.length;
      const subresourceCreate = verb === 'create' && row.resource === '*';
      const noun = subresourceCreate ? 'parent resource name' : 'name';
      return {
        icon: operation === 'not-served' ? 'circle-minus' : 'key-round', tone: operation === 'not-served' ? 'muted' : 'info', text: String(count),
        label: `${verb} ${row.resource}: ${subresourceCreate ? 'subresources only; ' : ''}limited to ${count} ${noun}${count === 1 ? '' : 's'}${operation === 'not-served' ? notAdvertised : ''}`,
        details: { label: subresourceCreate ? 'Subresource create only: parent resource names' : 'Resource names', values: names },
      };
    },
  };
}

function PageButtons({ axis, caption, previous, next, pending = false }: { readonly axis: string; readonly caption: string; readonly previous?: () => void; readonly next?: () => void; readonly pending?: boolean }) {
  if (!previous && !next && !pending) return null;
  return <Stack direction="row" align="center" gap={4}>
    <Button variant="ghost" size="row" disabledReason={pending ? 'Loading page' : previous ? undefined : 'First page'} onClick={previous}>{`Previous ${axis}`}</Button>
    <Text variant="caption">{caption}</Text>
    <Button variant="ghost" size="row" disabledReason={pending ? 'Loading page' : next ? undefined : 'Last page'} onClick={next}>{`Next ${axis}`}</Button>
  </Stack>;
}

function Pager({ axis, start, size, total, change }: { readonly axis: string; readonly start: number; readonly size: number; readonly total: number; readonly change: (index: number) => void }) {
  if (total <= size) return null;
  return <PageButtons axis={axis} caption={`${start + 1}–${Math.min(start + size, total)} / ${total}`}
    previous={start ? () => change(start - size) : undefined} next={start + size < total ? () => change(start + size) : undefined} />;
}

interface Scope {
  readonly mode: PermissionMode;
  readonly namespaced: boolean;
  readonly change: (mode: PermissionMode) => void;
}

const Grid = memo(function Grid({ targets, axis, scope }: { readonly targets: readonly PermissionRow[]; readonly axis: readonly string[]; readonly scope?: Scope }) {
  const [rowOffset, setFirstRow] = useState(0);
  const [columnOffset, setFirstColumn] = useState(0);
  const firstRow = Math.min(rowOffset, Math.floor(Math.max(0, targets.length - 1) / TARGETS_PER_PAGE) * TARGETS_PER_PAGE);
  const firstColumn = Math.min(columnOffset, Math.floor(Math.max(0, axis.length - 1) / COLUMNS) * COLUMNS);
  const { rows, cell } = useMemo(() => targetPage(targets, firstRow), [targets, firstRow]);
  const columns = useMemo(() => axis.slice(firstColumn, firstColumn + COLUMNS).map(id => ({ id, label: id })), [axis, firstColumn]);
  return <Stack gap={8}>
    <Matrix layout="expanded" columnSizing="content" label={scope ? scope.mode === 'all' ? 'Permissions by discovered resource' : 'Declared permissions by rule target' : 'Declared permissions by URL'}
      corner={scope ? '' : 'Non-resource URLs'} rows={rows} columns={columns} cell={cell}
      cornerControl={scope && <SegmentedControl label="Permission targets" value={scope.mode} options={scope.namespaced ? namespacedOptions : clusterOptions}
        onValueChange={next => { setFirstRow(0); setFirstColumn(0); scope.change(next); }} />} />
    {scope?.mode !== 'all' && <Pager axis={scope ? 'targets' : 'URL patterns'} start={firstRow} size={TARGETS_PER_PAGE} total={targets.length} change={setFirstRow} />}
    <Pager axis={scope ? 'verbs' : 'URL verbs'} start={firstColumn} size={COLUMNS} total={axis.length} change={setFirstColumn} />
  </Stack>;
});

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  readonly target: ResolvedResourceTarget;
}
type Failure = 'denied' | 'sign-in' | 'changed' | 'removed' | 'limit' | 'reset' | 'failed';
type Result = PermissionGrid | Failure;
interface Page {
  readonly number: number;
  readonly cursor: string;
  readonly catalogRevision?: string;
  readonly previous?: Page;
}
const firstPage: Page = { number: 1, cursor: '' };

function failure(error: unknown): Failure {
  const { code, status } = parseAppError(error);
  if (code === 'RESET_REQUIRED') return 'reset';
  if (code === 'RESOURCE_LIMIT') return 'limit';
  if (code === 'CONFLICT' || status === 409) return 'changed';
  if (code === 'NOT_FOUND' || status === 404) return 'removed';
  if (code === 'UNAUTHORIZED' || status === 401) return 'sign-in';
  if (code === 'FORBIDDEN' || status === 403) return 'denied';
  return 'failed';
}

function Load({ pluginID, record, version, mode, changeMode }: Pick<Props, 'pluginID' | 'record'> & { readonly version: string; readonly mode: PermissionMode; readonly changeMode: Scope['change'] }) {
  // The parent keys this read by its full identity. Replacing the surrounding record with the same revision is not a new request.
  const [address] = useState(() => ({ route: record.route, reference: record.record.reference }));
  const metadata = useConnectionMetadata({ pluginID, connectionID: address.route.connection });
  const fact = metadata.supported === true && metadata.snapshot?.connectionID === address.route.connection ? readFact(metadata, inventoryKey) : undefined;
  const digest = fact?.state === 'current' && typeof fact.value === 'string' && fact.value !== '' ? fact.value : undefined;
  const [seenDigest, setSeenDigest] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(firstPage);
  const { cursor, catalogRevision } = page;
  const request = useMemo(() => ({ mode, resourceVersion: version, cursor, catalogRevision, attempt }), [mode, version, cursor, catalogRevision, attempt]);
  const [response, setResponse] = useState<{ readonly request: typeof request; readonly result: Result }>();
  useEffect(() => {
    const controller = new AbortController();
    void readPermissions(pluginID, address.route, address.reference, request, controller.signal).then(grid => {
      if (!controller.signal.aborted) setResponse({ request, result: request.catalogRevision !== undefined && grid.catalogRevision !== request.catalogRevision ? 'reset' : grid });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setResponse({ request, result: failure(error) });
    });
    return () => controller.abort();
  }, [pluginID, address, request]);
  // Mode and page changes drop the prior evidence on render, not after an effect.
  const result = response?.request === request ? response.result : 'loading';
  const grid = typeof result === 'string' ? undefined : result;
  // Compare the current connection fact to the actual in-flight cursor or returned snapshot.
  // Unrelated metadata revisions, stale observations and a first matching digest do not refetch.
  const inventory = page.catalogRevision ?? grid?.catalogRevision;
  if (digest !== undefined && digest !== seenDigest && inventory !== undefined && (grid || result === 'loading' || result === 'reset')) {
    setSeenDigest(digest);
    if (digest !== inventory) setPage({ ...firstPage, catalogRevision: digest });
  }
  const unwatched = digest === undefined && (metadata.supported === false || (metadata.supported === true && !metadata.transportAvailable)
    || (metadata.error !== undefined && metadata.error !== null) || (metadata.snapshot !== undefined && metadata.snapshot.connectionID !== address.route.connection)
    || (fact !== undefined && fact.state !== 'loading'));
  const namespaced = address.reference.address.scope.some(part => part.dimension === 'namespace');
  const previous = page.previous;
  const paging = result === 'loading' && (previous !== undefined || (response?.request.mode === 'all' && response.request.cursor !== ''));
  const scope = useMemo<Scope>(() => ({ mode, namespaced, change: next => { setPage(firstPage); changeMode(next); } }), [mode, namespaced, changeMode]);
  const retry = () => { setAttempt(n => n + 1); };
  return <Stack gap={8}>
    <Grid scope={scope} targets={grid?.rows ?? noRows} axis={grid?.columns ?? noColumns} />
    {result === 'loading' && <ProgressBar label="Loading permissions" value="indeterminate" />}
    {result === 'denied' && <EmptyState compact icon="lock" title="Permission to read rules denied" />}
    {result === 'sign-in' && <EmptyState compact icon="lock" title="Sign in to this connection" />}
    {result === 'changed' && <EmptyState compact icon="shield" title="Rules changed" hint="Refresh this resource." />}
    {result === 'removed' && <EmptyState compact icon="shield" title="Resource no longer found" hint="Refresh this resource." />}
    {result === 'limit' && <EmptyState compact icon="shield" title="Permission grid exceeds the result limit" />}
    {result === 'reset' && <EmptyState compact icon="refresh" title="API discovery changed" action={{ label: 'Start at first page', onSelect: () => { setPage(digest === undefined ? firstPage : { ...firstPage, catalogRevision: digest }); retry(); } }} />}
    {result === 'failed' && <EmptyState compact icon="shield" title="Rules unavailable" action={{ label: 'Retry', onSelect: retry }} />}
    {mode === 'all' && (grid || paging) && <PageButtons axis="targets" caption={`Page ${page.number}`} pending={paging} previous={previous && (() => setPage(previous))}
      next={grid?.nextCursor ? () => setPage({ number: page.number + 1, cursor: grid.nextCursor, catalogRevision: grid.catalogRevision, previous: page }) : undefined} />}
    {grid && !grid.rows.length && <EmptyState compact icon="shield" title={mode === 'declared' ? grid.urlRows.length ? 'No declared resource targets' : 'No rules' : namespaced ? 'No namespaced resources discovered' : 'No resources discovered'} />}
    {grid?.discoveryIncomplete && <Notice tone="warning" live="status">API discovery is incomplete. Some resources and operations may be missing.</Notice>}
    {grid && unwatched && <Text variant="caption">Live discovery updates are unavailable. Showing a snapshot.</Text>}
    {grid && grid.urlRows.length > 0 && <Grid targets={grid.urlRows} axis={grid.urlColumns} />}
  </Stack>;
}

function Scoped({ pluginID, record, target, version }: Props & { readonly version: string }) {
  const [mode, changeMode] = useState<PermissionMode>('declared');
  // Keep the selected view, but drop every page, cursor and pending read when its evidence changes.
  return <Load key={JSON.stringify([target.targetId, target.catalogRevision, version])} pluginID={pluginID} record={record} version={version} mode={mode} changeMode={changeMode} />;
}

export function Permissions({ pluginID, target, record }: Props) {
  // A host that cannot distinguish applicability must not silently misrepresent these cells.
  if (Matrix.notApplicable !== 'not-applicable') return <EmptyState compact icon="shield" title="Update Omniview to view permissions" />;
  const version = record.record.sourceRevision;
  if (!version || !record.record.reference.incarnation) return <EmptyState compact icon="shield" title="Rules unavailable" />;
  const key = JSON.stringify([pluginID, record.route.connection, record.addressKey, record.record.reference.incarnation]);
  return <Scoped key={key} pluginID={pluginID} record={record} target={target} version={version} />;
}
