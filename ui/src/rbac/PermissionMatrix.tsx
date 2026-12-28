import { Matrix, usePendingVisible, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import { useCallback, useMemo } from 'react';

import { permissionFilterLabels, type PermissionContext, type PermissionQuery, type PermissionRow } from './read';
import type { WindowView } from './usePermissionWindow';

const granted: MatrixMark = { icon: 'check', tone: 'success', label: 'Granted by these rules' };
const notAdvertised = '; the API does not advertise this operation';
const grantedNotAdvertised: MatrixMark = { icon: 'circle-minus', tone: 'muted', label: granted.label + notAdvertised };
const unknown: MatrixMark = { text: '?', tone: 'muted', label: 'No grant from these rules; applicability unknown' };
const unknownURL: MatrixMark = { ...unknown, label: 'No grant from these rules; discovery does not list non-resource URL operations' };
const empty: readonly MatrixHeader[] = [];

// The server has resolved every cell. Missing, unrestricted and named grants are
// distinct even for verbs such as "constructor" and "__proto__".
function mark(row: PermissionRow, verb: string): MatrixMark | typeof Matrix.notApplicable | null {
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
  return { icon: operation === 'not-served' ? 'circle-minus' : 'key-round', tone: operation === 'not-served' ? 'muted' : 'info', text: String(count),
    label: `${verb} ${row.resource}: ${subresourceCreate ? 'subresources only; ' : ''}limited to ${count} ${noun}${count === 1 ? '' : 's'}${operation === 'not-served' ? notAdvertised : ''}`,
    details: { label: subresourceCreate ? 'Subresource create only: parent resource names' : 'Resource names', values: names } };
}

function selection(query: PermissionQuery) {
  const domain = query.domain === 'urls' ? 'Declared permissions by URL' : query.mode === 'all' ? 'Permissions by discovered resource' : 'Declared permissions by rule target';
  const groups = query.groups;
  const groupName = !groups?.length ? 'all API groups' : groups.length === 1 ? groups[0] || '(core)' : `${groups.length} API groups`;
  const filters = query.filters.length ? query.filters.map(value => permissionFilterLabels[value].toLowerCase()).join(' or ') : 'all permission states';
  return [domain, ...(query.domain === 'resources' ? [groupName] : []), filters, ...(query.search ? [`“${query.search}”`] : [])].join(' · ');
}

type CellMark = MatrixMark | readonly MatrixMark[] | typeof Matrix.notApplicable | null;
interface Props<TRow extends PermissionRow> {
  readonly query: PermissionQuery;
  readonly view?: WindowView<TRow, PermissionContext>;
  readonly label?: string;
  readonly markSample?: MatrixHeader['markSample'];
  readonly renderMark?: (row: TRow, verb: string) => CellMark | undefined;
  readonly awaiting: boolean;
  readonly next?: () => void;
  readonly range?: (start: number, end: number) => void;
  readonly disclosure?: { readonly collapsed: ReadonlySet<string>; readonly onToggle: (id: string) => void };
}

export function PermissionMatrix<TRow extends PermissionRow>({ query, view, label: title, markSample, renderMark, awaiting, next, range, disclosure }: Props<TRow>) {
  const slow = usePendingVisible(awaiting, { minVisibleMs: 0 });
  const more = usePendingVisible(awaiting ? false : view?.continuation ?? false, { minVisibleMs: 0 });
  const byID = view?.byID;
  const headers = view?.columns ?? empty;
  const shown = view?.query ?? query;
  const label = useMemo(() => title ?? selection(shown), [title, shown]);
  const columns = useMemo(() => markSample ? headers.map(header => ({ ...header, markSample })) : headers, [headers, markSample]);
  const cell = useCallback((id: string, verb: string): CellMark => {
    const row = byID!.get(id)!;
    const custom = renderMark?.(row, verb);
    return custom === undefined ? mark(row, verb) : custom;
  }, [byID, renderMark]);
  if (!view && !slow) return null;
  const urls = shown.domain === 'urls';
  return <Matrix label={slow && view ? `Previous results: ${label}` : label} layout="expanded" columnSizing="content" corner={urls ? 'Non-resource URLs' : ''} rows={view?.rows ?? empty} columns={columns} cell={cell}
    pending={slow && !view} groupDisclosure={disclosure} viewport={{ height: 'fill', resetKey: view?.snapshotKey, endKey: view?.nextCursor, onEndReached: awaiting ? undefined : next, onRangeChange: awaiting ? undefined : range }}
    activity={slow && view ? { placement: 'header', label: 'Updating permissions' } : !awaiting && more ? { placement: 'tail', label: urls ? 'Loading more URL patterns' : 'Loading more resource targets' } : undefined} />;
}
