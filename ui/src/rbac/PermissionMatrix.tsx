import { Matrix, usePendingVisible, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import { typeVisualKey } from '@omniviewdev/runtime/ui/v1';
import { useCallback } from 'react';

import { PROVIDER } from '../kinds/definition';

import type { PermissionQuery, PermissionRow } from './read';
import type { WindowView } from './usePermissionWindow';

const granted: MatrixMark = { icon: 'check', tone: 'success', label: 'Granted by these rules' };
const notAdvertised = '; the API does not advertise this operation';
const grantedNotAdvertised: MatrixMark = { icon: 'circle-minus', tone: 'muted', label: granted.label + notAdvertised };
const unknown: MatrixMark = { text: '?', tone: 'muted', label: 'No grant from these rules; applicability unknown' };
const unknownURL: MatrixMark = { ...unknown, label: 'No grant from these rules; discovery does not list non-resource URL operations' };
const empty: readonly MatrixHeader[] = [];
export const groupID = (group: string) => `group:${group}`;

export function permissionHeader({ id, group, resource, nonResourceURL }: PermissionRow): MatrixHeader {
  if (nonResourceURL !== '') return { id, label: nonResourceURL, visual: { fallback: 'globe' } };
  const slash = resource.indexOf('/');
  const parent = slash === -1 ? resource : resource.slice(0, slash);
  return { id, label: resource, group: { id: groupID(group), label: group || '(core)' },
    visual: parent === '*' || group === '*' ? { fallback: 'layers' } : { type: typeVisualKey(PROVIDER, `k8s:${group}/${parent}`), fallback: 'box' } };
}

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

const filterNames = { all: 'all permission states', granted: 'with grants', limited: 'name-limited grants', ungranted: 'without grants', available: 'advertised operations' };
function selection(query: PermissionQuery) {
  const domain = query.domain === 'urls' ? 'Declared permissions by URL' : query.mode === 'all' ? 'Permissions by discovered resource' : 'Declared permissions by rule target';
  return [domain, ...(query.domain === 'resources' ? [query.group === undefined ? 'all API groups' : query.group || '(core)'] : []), filterNames[query.filter], ...(query.search ? [`“${query.search}”`] : [])].join(' · ');
}

interface Props {
  readonly query: PermissionQuery;
  readonly view?: WindowView;
  readonly joinedStart: boolean;
  readonly awaiting: boolean;
  readonly next?: () => void;
  readonly range?: (start: number, end: number) => void;
  readonly disclosure?: { readonly collapsed: ReadonlySet<string>; readonly onToggle: (id: string) => void };
}

export function PermissionMatrix({ query, view, joinedStart, awaiting, next, range, disclosure }: Props) {
  const slow = usePendingVisible(awaiting, { minVisibleMs: 0 });
  const more = usePendingVisible(awaiting ? false : view?.continuation ?? false, { minVisibleMs: 0 });
  const byID = view?.byID;
  const cell = useCallback((id: string, verb: string) => mark(byID!.get(id)!, verb), [byID]);
  if (!view && !slow) return null;
  const shown = view?.query ?? query;
  const urls = shown.domain === 'urls';
  const label = selection(shown);
  return <Matrix label={awaiting && view ? `Previous results: ${label}` : label} layout="expanded" columnSizing="content" corner={urls ? 'Non-resource URLs' : ''} rows={view?.rows ?? empty} columns={view?.columns ?? empty} cell={cell}
    pending={slow && !view} groupDisclosure={disclosure} viewport={{ height: 'fill', joinedStart, resetKey: view?.snapshotKey, endKey: view?.nextCursor, onEndReached: next, onRangeChange: range }}
    activity={slow && view ? { placement: 'header', label: 'Updating permissions' } : !awaiting && more ? { placement: 'tail', label: urls ? 'Loading more URL patterns' : 'Loading more resource targets' } : undefined} />;
}
