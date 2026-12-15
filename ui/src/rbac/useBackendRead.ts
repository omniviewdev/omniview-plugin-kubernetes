import { parseAppError, type AccessRoute, type HostRecord, type ResolvedResourceTarget, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useState } from 'react';

import { supersedes, usePermissionMetadata } from './usePermissionFrame';

// A read of the plugin's backend about ONE object, kept current by the backend's own word that RBAC changed: the Overview cards of a ServiceAccount (the bindings that name it) and of a Role (the bindings that grant it) are such reads. The backend watches
// the Roles, ClusterRoles, RoleBindings and ClusterRoleBindings the answer covers and publishes the connection fact `kubernetes.rbac.workload_revision` when any of them changes (`pkg/plugin/resource/editor_workload_rbac_watch.go`); the answer
// carries the revision it covers. This hook asks again when the fact is newer than the answer, and on no other cause: no timer, and no list of anything is read by the page. What was drawn stays drawn while the next answer is on its way, and an
// answer that says what the last said keeps the last. The metadata is read with the page's own, so a connection whose facts are not delivered says so (`live: false`) and the page shows a snapshot, never a claim that it follows.

/** Why a read gave nothing: the viewer may not read it (`denied`), the session ended (`sign-in`), the object is gone (`removed`) or changed under the read (`changed`), or the read failed (`failed`). */
export type ReadFailure = 'denied' | 'sign-in' | 'removed' | 'changed' | 'failed';

export type BackendRead<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: T }
  /** `value` is the last answer, kept beside the failure of the read that came after it. */
  | { readonly kind: 'failed'; readonly failure: ReadFailure; readonly value?: T };

/** An answer carries the revision of the RBAC watches it covers: what the hook compares the connection's fact with. */
export type Revisioned = { readonly watchRevision: string };

/** The reads that cross a change of RBAC are made again by the backend; one that still does is made again here this many times, then it is a failure. */
const RESETS = 2;

export function failureOf(error: unknown): ReadFailure | 'reset' {
  const { code, status } = parseAppError(error);
  if (code === 'RESET_REQUIRED') return 'reset';
  if (code === 'CONFLICT' || status === 409) return 'changed';
  if (code === 'NOT_FOUND' || status === 404) return 'removed';
  if (code === 'UNAUTHORIZED' || status === 401) return 'sign-in';
  if (code === 'FORBIDDEN' || status === 403) return 'denied';
  return 'failed';
}

export type BackendReader<T> = (route: AccessRoute, reference: ResourceReference, version: string, signal: AbortSignal) => Promise<T>;

type Held<T> = { readonly identity: string; readonly read: BackendRead<T> };

/**
 * Reads `load` for the object of `record`, and again when the backend says RBAC changed. `record` and `target` are present only while the page can name the object's current version: nothing is read without them. `shown` is the record the page draws:
 * the answer for that object stays while the object is read again, and is no answer for another. `load` must be a stable function (a module's own), `same` says whether two answers say the same, so that one that does is not drawn again.
 */
export function useBackendRead<T extends Revisioned>(
  pluginID: string,
  shown: HostRecord | undefined,
  record: HostRecord | undefined,
  target: ResolvedResourceTarget | undefined,
  load: BackendReader<T>,
  same: (a: T, b: T) => boolean,
): { readonly read: BackendRead<T>; readonly retry: () => void; readonly live: boolean } {
  const reference = record?.record.reference;
  const version = record?.record.sourceRevision;
  const bound =
    record !== undefined && target !== undefined && reference?.incarnation !== undefined && version !== undefined && version !== ''
      ? { route: record.route, reference, version, key: JSON.stringify([record.addressKey, reference.incarnation, version, target.catalogRevision]) }
      : undefined;
  const key = bound?.key ?? '';
  const identity = shown === undefined ? '' : JSON.stringify([shown.addressKey, shown.record.reference.incarnation]);
  const { watchRevision, unavailable } = usePermissionMetadata(pluginID, shown?.route.connection, true, shown !== undefined);
  const [held, setHeld] = useState<Held<T>>({ identity, read: { kind: 'loading' } });
  const [attempt, setAttempt] = useState(0);
  const current = held.identity === identity ? held.read : undefined;
  const last = current?.kind === 'ready' ? current.value : current?.kind === 'failed' ? current.value : undefined;
  // The connection says RBAC moved on past the answer drawn: ask again. A fact that is not newer than the answer asks nothing, and the answer's own revision is what a later fact is compared with.
  const wanted = last !== undefined && watchRevision !== undefined && supersedes(watchRevision, last.watchRevision) ? watchRevision : undefined;
  // The newest revision the page has asked for: once a new answer covers it `wanted` is empty again, and that is no new cause to read.
  const [asked, setAsked] = useState<string | undefined>(undefined);
  if (wanted !== undefined && wanted !== asked) {
    setAsked(wanted);
  }

  useEffect(() => {
    if (bound === undefined) {
      return undefined;
    }

    const controller = new AbortController();
    let resets = 0;
    const run = (): void => {
      load(bound.route, bound.reference, bound.version, controller.signal).then(
        (value) => {
          if (!controller.signal.aborted) {
            setHeld((previous) => (previous.identity === identity && previous.read.kind === 'ready' && same(previous.read.value, value) ? previous : { identity, read: { kind: 'ready', value } }));
          }
        },
        (error: unknown) => {
          if (controller.signal.aborted) {
            return;
          }

          const failure = failureOf(error);
          if (failure === 'reset' && resets < RESETS) {
            resets += 1;
            run();
            return;
          }

          setHeld((previous) => {
            const value = previous.identity === identity && previous.read.kind !== 'loading' ? previous.read.value : undefined;
            return { identity, read: { kind: 'failed', failure: failure === 'reset' ? 'failed' : failure, ...(value === undefined ? {} : { value }) } };
          });
        },
      );
    };
    run();
    return () => {
      controller.abort();
    };
    // The record and target are named by `key`, the object by `identity` (which `key` holds too); a new answer to the same key is asked for by `attempt` and `asked`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt, asked]);

  const retry = useCallback(() => {
    setAttempt((count) => count + 1);
  }, []);
  return { read: current ?? { kind: 'loading' }, retry, live: !unavailable };
}
