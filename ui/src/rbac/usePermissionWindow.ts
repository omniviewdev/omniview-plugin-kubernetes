import type { MatrixHeader, PendingSource } from '@omniviewdev/kit';
import { parseAppError, typeVisualKey } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';

import { PROVIDER } from '../kinds/definition';

import type { PermissionContext, PermissionGrid, PermissionQuery, PermissionRow } from './read';

export type Failure = 'denied' | 'sign-in' | 'changed' | 'removed' | 'limit' | 'reset' | 'failed';
export type ReadWindow<TQuery extends PermissionQuery = PermissionQuery, TRow extends PermissionRow = PermissionRow, TContext extends PermissionContext = never> =
  (query: TQuery, cursor: string, folded: readonly string[], signal: AbortSignal, initial: boolean) => Promise<PermissionGrid<TRow, TContext>>;
export interface WindowView<TRow extends PermissionRow = PermissionRow, TContext extends PermissionContext = never> {
  /** Changes when a new query is accepted, never when its next window arrives. */
  readonly snapshotKey: object;
  /** Only outstanding reads beyond the first window. Subscribers need not render to start their delay. */
  readonly continuation: PendingSource;
  readonly query: PermissionQuery;
  readonly catalogRevision: string;
  readonly discoveryIncomplete: boolean;
  readonly groups: readonly string[];
  readonly urlCount: number;
  readonly columns: readonly MatrixHeader[];
  readonly rows: readonly MatrixHeader[];
  readonly byID: ReadonlyMap<string, TRow>;
  readonly nextCursor: string;
  readonly context?: TContext;
}
interface Gap { readonly cursor: string; readonly endCursor: string; readonly seek: boolean; readonly folded: readonly string[] }
interface Bucket { readonly group: string; readonly rows: MatrixHeader[]; start: number; gap?: Gap | null }
interface WindowKey { readonly authority: string; readonly query: PermissionQuery; readonly expectedRevision?: string; readonly attempt: number }
interface Publication<TRow extends PermissionRow, TContext extends PermissionContext> { readonly key: WindowKey; readonly view?: WindowView<TRow, TContext>; readonly failure?: Failure }
interface Controls {
  readonly key: WindowKey;
  readonly next: () => void;
  readonly range: (start: number, end: number) => void;
  readonly fold: (groups: ReadonlySet<string>) => void;
}
const none: readonly string[] = [];

export const groupID = (group: string) => `group:${group}`;

function permissionHeader({ id, group, resource, nonResourceURL, label = resource }: PermissionRow): MatrixHeader {
  if (nonResourceURL !== '') return { id, label: nonResourceURL, visual: { fallback: 'globe' } };
  const slash = resource.indexOf('/');
  const parent = slash === -1 ? resource : resource.slice(0, slash);
  return { id, label, group: { id: groupID(group), label: group || '(core)' },
    visual: parent === '*' || group === '*' ? { fallback: 'layers' } : { type: typeVisualKey(PROVIDER, `k8s:${group}/${parent}`), fallback: 'box' } };
}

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

/** One inventory, one query. Only user-reached windows are acquired. The catalog's
 * opaque global cursor crosses folded groups without reading their members. A reopened
 * group can fill its own gap independently, without dropping later groups or focus. */
export function usePermissionWindow<TQuery extends PermissionQuery, TRow extends PermissionRow, TContext extends PermissionContext>(
  authority: string, query: TQuery | undefined, expectedRevision: string | undefined, attempt: number,
  read: ReadWindow<TQuery, TRow, TContext>, collapsed: ReadonlySet<string>,
) {
  const key = useMemo(() => query && ({ authority, query, expectedRevision, attempt }), [authority, query, expectedRevision, attempt]);
  const [publication, publish] = useState<Publication<TRow, TContext>>();
  const controls = useRef<Controls | undefined>(undefined);
  const getFolded = useEffectEvent(() => collapsed);
  const getReader = useEffectEvent(() => read);
  useEffect(() => {
    if (!key) return;
    const activeKey = key;
    const base = key.query;
    // Transport callbacks may be recreated by watch renders. Callers put every
    // admission input in the key; only a new key starts a new acquisition.
    const acquire = getReader();
    const controller = new AbortController();
    const { signal } = controller;
    const buckets = new Map<string, Bucket>();
    const byID = new Map<string, TRow>();
    let folded = getFolded();
    let view: WindowView<TRow, TContext> | undefined;
    let rootBusy = false;
    let gapBusy = false;
    let lastGroup: string | undefined;
    let rangeStart = 0;
    let rangeEnd = 0;
    let loadingMore = false;
    const listeners = new Set<() => void>();
    const continuation: PendingSource = {
      getSnapshot: () => loadingMore,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    function updateActivity() {
      const busy = !signal.aborted && !!view?.rows.length && (rootBusy || gapBusy);
      if (busy === loadingMore) return;
      loadingMore = busy;
      for (const listener of listeners) listener();
    }

    // Only inserting newly revealed children before an already loaded group needs a
    // reindex. Ordinary scrolling appends a window; folding is entirely the kit's job.
    function reindex() {
      if (!view) return;
      const rows: MatrixHeader[] = [];
      for (const bucket of buckets.values()) {
        bucket.start = rows.length;
        for (const row of bucket.rows) rows.push(row);
      }
      view = { ...view, rows };
      publish({ key: activeKey, view });
    }

    function add(row: TRow, added?: MatrixHeader[]): Bucket {
      let bucket = buckets.get(row.group);
      if (!bucket) { bucket = { group: row.group, rows: [], start: byID.size }; buckets.set(row.group, bucket); }
      if (!byID.has(row.id)) {
        byID.set(row.id, row);
        const target = permissionHeader(row);
        bucket.rows.push(target);
        added?.push(target);
      }
      return bucket;
    }

    function check(cursor: string, page: PermissionGrid<TRow, TContext>): boolean {
      if (signal.aborted) return false;
      const revision = view?.catalogRevision ?? activeKey.expectedRevision;
      if ((revision !== undefined && revision !== page.catalogRevision) || (cursor !== '' && cursor === page.nextCursor) ||
        (view && view.context?.rulesRevision !== page.context?.rulesRevision)) {
        stop('reset');
        return false;
      }
      return true;
    }

    function stop(problem: Failure) {
      controller.abort();
      updateActivity();
      // A network failure may leave a readable prefix. Never retain grants after
      // access, role identity, inventory or the provider's evidence limit changes.
      publish({ key: activeKey, failure: problem, view: problem === 'failed' ? view : undefined });
    }

    function reject(reason: unknown) {
      if (!signal.aborted) stop(failure(reason));
    }

    function fillVisibleGap() {
      if (signal.aborted || gapBusy || !view || base.domain !== 'resources') return;
      const end = Math.min(rangeEnd, view.rows.length);
      for (let i = rangeStart; i < end;) {
        const bucket = buckets.get(byID.get(view.rows[i].id)!.group)!;
        i = bucket.start + bucket.rows.length;
        const gap = bucket.gap;
        if (!gap || folded.has(bucket.group) || i > end) continue;
        // Reuse the original window and axis. Reading by exact group instead
        // would omit verbs contributed by other groups and mislabel missing evidence.
        const rest = gap.folded.includes(bucket.group) ? gap.folded.filter(group => group !== bucket.group) : gap.folded;
        gapBusy = true;
        updateActivity();
        void acquire(base, gap.cursor, rest, signal, false).then(page => {
          if (!check(gap.cursor, page)) return;
          let passed = false;
          let reached = !gap.seek;
          const previous = bucket.rows.length;
          for (const member of page.rows) {
            if (member.group !== bucket.group) { if (!reached) continue; passed = true; break; }
            reached = true;
            add(member);
          }
          // The root's folded window already crossed this group. Reaching its
          // raw continuation proves there are no children left to recover.
          bucket.gap = !passed && page.nextCursor && page.nextCursor !== gap.endCursor
            ? { cursor: page.nextCursor, endCursor: gap.endCursor, seek: !reached, folded: rest }
            : null;
          gapBusy = false;
          if (bucket.rows.length !== previous) reindex();
          // The group's first page can be entirely inside the prefix already seen.
          fillVisibleGap();
          updateActivity();
        }, reject);
        return;
      }
    }

    function next() {
      if (signal.aborted || rootBusy || (view && !view.nextCursor)) return;
      const cursor = view?.nextCursor ?? '';
      const requestedFold = folded;
      const projection = base.domain === 'resources' && requestedFold.size ? [...requestedFold] : none;
      rootBusy = true;
      updateActivity();
      void acquire(base, cursor, projection, signal, !view).then(page => {
        if (!check(cursor, page)) return;
        if (cursor && lastGroup !== undefined && requestedFold.has(lastGroup)) {
          const previous = buckets.get(lastGroup)!;
          if (previous.gap === undefined) previous.gap = { cursor, endCursor: page.nextCursor, seek: false, folded: projection };
        }
        const added: MatrixHeader[] = [];
        for (const row of page.rows) {
          const bucket = add(row, added);
          if (bucket.gap === undefined && requestedFold.has(row.group)) bucket.gap = { cursor, endCursor: page.nextCursor, seek: true, folded: projection };
          lastGroup = row.group;
        }
        if (!view) {
          view = { snapshotKey: activeKey, continuation, query: base, catalogRevision: page.catalogRevision, discoveryIncomplete: page.discoveryIncomplete, groups: page.groups, urlCount: page.urlCount,
            columns: page.columns.map(id => ({ id, label: id })), rows: added, byID, nextCursor: page.nextCursor, context: page.context };
        } else view = { ...view, rows: added.length ? view.rows.concat(added) : view.rows, nextCursor: page.nextCursor };
        rootBusy = false;
        if (!view.rows.length && view.nextCursor) next();
        else { publish({ key: activeKey, view }); fillVisibleGap(); }
        updateActivity();
      }, reject);
    }
    const active: Controls = { key, next, range: (start, end) => { rangeStart = start; rangeEnd = end; fillVisibleGap(); },
      fold: groups => { folded = groups; } };
    controls.current = active;
    next();
    return () => { controller.abort(); updateActivity(); if (controls.current === active) controls.current = undefined; };
  }, [key]);
  const next = useCallback(() => { const active = controls.current; if (active && active.key === key) active.next(); }, [key]);
  const range = useCallback((start: number, end: number) => { const active = controls.current; if (active && active.key === key) active.range(start, end); }, [key]);
  const fold = useCallback((groups: ReadonlySet<string>) => { const active = controls.current; if (active && active.key === key) active.fold(groups); }, [key]);
  return { current: publication?.key === key ? publication : undefined, last: publication, next, range, fold };
}
