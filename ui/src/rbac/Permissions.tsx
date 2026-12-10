import { Button, EmptyState, Matrix, ProgressBar, Stack, Text, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import { parseAppError, typeVisualKey, type HostRecord, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v1';
import { memo, useEffect, useMemo, useState } from 'react';

import { PROVIDER } from '../kinds/definition';

import { readPermissions, type PermissionGrid, type PermissionRow } from './read';

const ROWS = 32;
const COLUMNS = 16;
const granted: MatrixMark = { icon: 'check', tone: 'success', label: 'Granted for this target' };

function header({ id, group, resource, nonResourceURL }: PermissionRow): MatrixHeader {
  if (nonResourceURL !== '') return { id, label: nonResourceURL, visual: { fallback: 'globe' } };
  const slash = resource.indexOf('/');
  const parent = slash === -1 ? resource : resource.slice(0, slash);
  return {
    id, label: resource, group: { id: `group:${group}`, label: group || 'core' },
    visual: parent === '*' || group === '*' ? { fallback: 'layers' } : { type: typeVisualKey(PROVIDER, `k8s:${group}/${parent}`), fallback: 'box' },
  };
}

// Index only the visible targets. The backend has already resolved every grant;
// a cell does one row lookup and reads the exact verb, including unusual keys.
function targetPage(targets: readonly PermissionRow[], first: number) {
  const rows: MatrixHeader[] = [];
  const byID = new Map<string, PermissionRow>();
  const end = Math.min(first + ROWS, targets.length);
  for (let i = first; i < end; i++) {
    const row = targets[i];
    rows.push(header(row));
    byID.set(row.id, row);
  }
  return {
    rows,
    cell: (id: string, verb: string): MatrixMark | null => {
      const row = byID.get(id)!;
      if (!Object.hasOwn(row.cells, verb)) return null;
      const names = row.cells[verb];
      if (names === null) return granted;
      const count = names.length;
      return {
        icon: 'key-round', tone: 'info', text: String(count),
        label: `${verb} ${row.resource}: limited to ${count} ${count === 1 ? 'name' : 'names'}`,
        details: { label: 'Resource names', values: names },
      };
    },
  };
}

function Pager({ axis, start, size, total, change }: { readonly axis: string; readonly start: number; readonly size: number; readonly total: number; readonly change: (index: number) => void }) {
  if (total <= size) return null;
  return <Stack direction="row" align="center" gap={4}>
    <Button variant="ghost" size="row" disabledReason={start === 0 ? 'First page' : undefined} onClick={() => change(start - size)}>{`Previous ${axis}`}</Button>
    <Text variant="caption">{`${start + 1}–${Math.min(start + size, total)} / ${total}`}</Text>
    <Button variant="ghost" size="row" disabledReason={start + size >= total ? 'Last page' : undefined} onClick={() => change(start + size)}>{`Next ${axis}`}</Button>
  </Stack>;
}

const Grid = memo(function Grid({ targets, axis, urls = false }: { readonly targets: readonly PermissionRow[]; readonly axis: readonly string[]; readonly urls?: boolean }) {
  const [firstRow, setFirstRow] = useState(0);
  const [firstColumn, setFirstColumn] = useState(0);
  const { rows, cell } = useMemo(() => targetPage(targets, firstRow), [targets, firstRow]);
  const columns = useMemo(() => axis.slice(firstColumn, firstColumn + COLUMNS).map(id => ({ id, label: id })), [axis, firstColumn]);
  return <Stack gap={8}>
    <Matrix layout="expanded" label={urls ? 'Declared permissions by URL' : 'Declared permissions by rule target'} corner={urls ? 'Non-resource URLs' : ''} rows={rows} columns={columns} cell={cell} />
    <Pager axis={urls ? 'URL patterns' : 'targets'} start={firstRow} size={ROWS} total={targets.length} change={setFirstRow} />
    <Pager axis={urls ? 'URL verbs' : 'verbs'} start={firstColumn} size={COLUMNS} total={axis.length} change={setFirstColumn} />
  </Stack>;
});

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  readonly target: ResolvedResourceTarget;
}
type Result = { readonly grid: PermissionGrid } | 'loading' | 'denied' | 'sign-in' | 'changed' | 'removed' | 'limit' | 'failed';

function Load({ pluginID, record, version }: Pick<Props, 'pluginID' | 'record'> & { readonly version: string }) {
  // The parent keys this read by its full identity. Replacing the surrounding record with the same revision is not a new request.
  const [address] = useState(() => ({ route: record.route, reference: record.record.reference }));
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result>('loading');
  useEffect(() => {
    const controller = new AbortController();
    void readPermissions(pluginID, address.route, address.reference, version, controller.signal).then(grid => {
      if (!controller.signal.aborted) setResult({ grid });
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      const { code, status } = parseAppError(error);
      if (code === 'RESOURCE_LIMIT') setResult('limit');
      else if (code === 'CONFLICT' || status === 409) setResult('changed');
      else if (code === 'NOT_FOUND' || status === 404) setResult('removed');
      else if (code === 'UNAUTHORIZED' || status === 401) setResult('sign-in');
      else if (code === 'FORBIDDEN' || status === 403) setResult('denied');
      else setResult('failed');
    });
    return () => controller.abort();
  }, [pluginID, address, version, attempt]);
  if (result === 'loading') return <ProgressBar label="Loading permissions" value="indeterminate" />;
  if (result === 'denied') return <EmptyState compact icon="lock" title="Permission to read rules denied" />;
  if (result === 'sign-in') return <EmptyState compact icon="lock" title="Sign in to this connection" />;
  if (result === 'removed') return <EmptyState compact icon="shield" title="Resource no longer found" hint="Refresh this resource." />;
  if (result === 'changed') return <EmptyState compact icon="shield" title="Rules changed" hint="Refresh this resource." />;
  if (result === 'limit') return <EmptyState compact icon="shield" title="Permission grid exceeds the result limit" />;
  if (result === 'failed') return <EmptyState compact icon="shield" title="Rules unavailable" action={{ label: 'Retry', onSelect: () => { setResult('loading'); setAttempt(n => n + 1); } }} />;
  const { rows, columns, urlRows, urlColumns } = result.grid;
  if (!rows.length && !urlRows.length) return <EmptyState compact icon="shield" title="No rules" />;
  return <Stack gap={16}>
    {rows.length ? <Grid targets={rows} axis={columns} /> : null}
    {urlRows.length ? <Grid targets={urlRows} axis={urlColumns} urls /> : null}
  </Stack>;
}

export function Permissions({ pluginID, target, record }: Props) {
  // An older host would lose the meaning of a name-limited cell. Never downgrade it to a plain mark.
  if (!Matrix.supportsCellDetails) return <EmptyState compact icon="shield" title="Update Omniview to view permissions" />;
  const version = record.record.sourceRevision;
  if (!version || !record.record.reference.incarnation) return <EmptyState compact icon="shield" title="Rules unavailable" />;
  const key = JSON.stringify([pluginID, target.targetId, target.catalogRevision, record.route.connection, record.addressKey, record.record.reference.incarnation, version]);
  return <Load key={key} pluginID={pluginID} record={record} version={version} />;
}
