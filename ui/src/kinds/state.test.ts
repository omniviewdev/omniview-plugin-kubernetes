import type { DataState, HostSourceStatus } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { connectionState, kindFailure, readKindState, stateFailure, type KindReads } from './state';

// What the runtime hooks return for each state of a connection, captured on 2026-11-16 from the real host (server mode, the Kubernetes
// plugin 0.21.2, kind v1.35) through a kubeconfig with four contexts: a good one, a bogus token, a service account with no rights, and
// a server nobody listens on. docs/ui-next/status/1a.2.md has the capture and how to repeat it.

const NOTHING = { error: null } as const;

/** Connected, with every step answered and nothing read yet; each test changes what it is about. */
const connected: KindReads = {
  phase: 'connected',
  message: undefined,
  catalog: { loaded: true, offersType: true, error: null },
  target: NOTHING,
  read: { failure: undefined },
  rows: 0,
  complete: false,
};
/** What the error of a read and the status of its source say went wrong: the error, or the error its source status holds (a source that fails after it opened says so in its status, not in the error of the read). */
const readFailure = (error: unknown, source: HostSourceStatus | undefined) => kindFailure(error) ?? kindFailure(source?.state === 'failed' ? source.error : undefined);
/** What a test changes. */
type Change = Partial<Omit<KindReads, 'read'>> & { readonly read?: { readonly error: unknown; readonly source: HostSourceStatus | undefined } };
const reads = ({ read, ...change }: Change): KindReads => ({ ...connected, ...change, ...(read === undefined ? {} : { read: { failure: readFailure(read.error, read.source) } }) });

// An error as the Wails transport and the host deliver it: the host's complete error envelope.
const envelope = (status: number, type: string, code?: string) => ({ type, title: 'x', status, detail: 'The operation could not be completed.', ...(code ? { code } : {}) });
const FORBIDDEN = envelope(403, 'omniview:resource/forbidden', 'FORBIDDEN');
const UNAUTHORIZED = envelope(401, 'omniview:resource/unauthorized', 'UNAUTHORIZED');
const UNAVAILABLE = envelope(503, 'omniview:connection/failed', 'UNAVAILABLE');
const BROKEN = envelope(500, 'omniview:internal', 'INTERNAL');

// What the state of a binding says went wrong, in the host's words (`DataState`): a list reads through a binding, and the host files the failure by its own table.
describe('the state of a binding (useBinding)', () => {
  const state = (phase: DataState['phase'], error?: DataState['error']): DataState => ({ phase, freshness: 'stale', coverage: 'unknown', source: { owner: 'sessions', key: 'k' }, ...(error === undefined ? {} : { error }) });

  it('says nothing for a binding that is on its way, ready, or not open', () => {
    for (const phase of ['idle', 'loading', 'ready'] as const) {
      expect(stateFailure(state(phase))).toBeUndefined();
    }
  });

  it('files a denial as a refusal, except one that says the person must sign in', () => {
    const refused = stateFailure(state('denied', { code: 'FORBIDDEN', message: 'text of the error' }));
    expect(refused).toEqual({ kind: 'denied', message: expect.any(String) });
    expect(refused?.message).not.toContain('text of the error');
    expect(stateFailure(state('denied', { code: 'UNAUTHORIZED', message: 'text of the error' }))).toMatchObject({ kind: 'needs-sign-in' });
  });

  it('files a source that cannot be reached as unreachable, a refused type as unsupported, and any other failure as a failure', () => {
    expect(stateFailure(state('unavailable', { code: 'UNAVAILABLE', message: 'This data cannot be reached right now.' }))).toMatchObject({ kind: 'unreachable' });
    expect(stateFailure(state('failed', { code: 'UNSUPPORTED', message: 'This binding is not read through useBinding.' }))).toMatchObject({ kind: 'unsupported' });
    expect(stateFailure(state('failed', { code: 'INTERNAL', message: 'This data could not be read.' }))).toMatchObject({ kind: 'failed' });
    expect(stateFailure(state('not-found'))).toMatchObject({ kind: 'failed' });
  });

  it('is what a list says of its read: rows kept beside the failure, and the failure alone when there are none', () => {
    const failure = stateFailure(state('unavailable', { code: 'UNAVAILABLE', message: 'This data cannot be reached right now.' }));

    expect(readKindState(reads({ rows: 12, complete: true, read: { error: null, source: undefined } })).failure).toBeUndefined();
    expect(readKindState({ ...connected, rows: 12, complete: true, read: { failure } })).toMatchObject({ state: { kind: 'loaded' }, failure: { kind: 'unreachable' } });
    expect(readKindState({ ...connected, read: { failure } }).state).toMatchObject({ kind: 'unreachable' });
  });
});

describe('the connection, before anything is read (useConnectionReadiness)', () => {
  const state = (phase: KindReads['phase'], message?: string) => readKindState(reads({ phase, message })).state;

  it('is connecting while the runtime checks or starts the connection', () => {
    expect(state('checking')).toEqual({ kind: 'connecting' });
    expect(state('connecting')).toEqual({ kind: 'connecting' });
  });

  it('is disconnected when the runtime found it stopped: it never connects by itself, the caller decides (D4)', () => {
    expect(state('disconnected')).toEqual({ kind: 'disconnected' });
  });

  it('needs sign-in when the provider wants credentials (captured: a bogus token)', () => {
    expect(state('unauthorized', 'The provider requires authentication.')).toEqual({ kind: 'needs-sign-in', message: 'The provider requires authentication.' });
  });

  it('is denied when the connection check is forbidden', () => {
    expect(state('forbidden', 'Forbidden.')).toEqual({ kind: 'denied', message: 'Forbidden.' });
  });

  it('is unreachable when the check failed (captured: a server nobody listens on)', () => {
    expect(state('error', 'resource operation failed')).toEqual({ kind: 'unreachable', message: 'resource operation failed' });
  });

  it('says the connection is gone when the runtime does not know it (captured: an id the plugin lists no more)', () => {
    expect(state('not-found', 'resource operation failed')).toEqual({ kind: 'not-found', message: 'resource operation failed' });
  });

  it('reads nothing else until the connection is ready: a stale error or a row count of an earlier connection does not speak', () => {
    const result = readKindState(reads({ phase: 'disconnected', catalog: { loaded: true, offersType: false, error: FORBIDDEN }, rows: 12, complete: true }));

    expect(result).toEqual({ state: { kind: 'disconnected' }, failure: undefined });
  });
});

// The overview page reads the connection without reading any kind: it asks the phase alone, which is the first thing `readKindState` asks (so the two never say two things).
describe('connectionState: what the phase of the connection says, with nothing else read', () => {
  const phases: ReadonlyArray<KindReads['phase']> = ['checking', 'connecting', 'disconnected', 'unauthorized', 'forbidden', 'not-found', 'error'];

  it.each(phases)('is what readKindState says for the phase %s, whatever else was read', (phase) => {
    expect(connectionState(phase, 'words')).toEqual(readKindState(reads({ phase, message: 'words', catalog: { loaded: true, offersType: false, error: FORBIDDEN }, rows: 3, complete: true })).state);
  });

  it('is nothing for a connection that is ready: the reads decide what it says', () => {
    expect(connectionState('connected', undefined)).toBeUndefined();
  });
});

describe('connected: the catalog and the target', () => {
  it('is loading while the catalog, the target or the first rows are on their way', () => {
    expect(readKindState(reads({ catalog: { loaded: false, offersType: false, error: null } })).state).toEqual({ kind: 'loading' });
    expect(readKindState(connected).state).toEqual({ kind: 'loading' });
  });

  it('is unsupported when the catalog does not list the Pod type', () => {
    expect(readKindState(reads({ catalog: { loaded: true, offersType: false, error: null } })).state).toEqual({ kind: 'unsupported' });
  });

  it('files an error of the catalog or the target by what it says', () => {
    expect(readKindState(reads({ catalog: { loaded: false, offersType: false, error: FORBIDDEN } })).state).toMatchObject({ kind: 'denied' });
    expect(readKindState(reads({ catalog: { loaded: false, offersType: false, error: UNAUTHORIZED } })).state).toMatchObject({ kind: 'needs-sign-in' });
    expect(readKindState(reads({ target: { error: UNAVAILABLE } })).state).toMatchObject({ kind: 'unreachable' });
    expect(readKindState(reads({ target: { error: BROKEN } })).state).toMatchObject({ kind: 'failed' });
  });
});

describe('connected: the rows', () => {
  // Captured: the service account with no rights connects, lists the catalog and resolves the target, then the source fails.
  const forbiddenSource: HostSourceStatus = { state: 'failed', mode: 'snapshotAndUpdates', count: { kind: 'exact', value: '0' }, error: { code: 'FORBIDDEN', title: '', message: 'Source session failed.' } };
  const forbiddenRead = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };

  it('is denied when the source of a connected, allowed connection fails with FORBIDDEN (captured)', () => {
    const result = readKindState(reads({ read: { error: forbiddenRead, source: forbiddenSource } }));

    expect(result.state).toMatchObject({ kind: 'denied' });
    expect(result.failure).toBeUndefined();
  });

  it('reads the failure from the source when the query itself holds no error (a source that fails after the first snapshot)', () => {
    const result = readKindState(reads({ read: { error: null, source: forbiddenSource }, rows: 40, complete: true }));

    expect(result.state).toEqual({ kind: 'loaded' });
    expect(result.failure).toMatchObject({ kind: 'denied' });
  });

  it('files an RPC error of the read by its status', () => {
    expect(readKindState(reads({ read: { error: UNAUTHORIZED, source: undefined } })).state).toMatchObject({ kind: 'needs-sign-in' });
    expect(readKindState(reads({ read: { error: UNAVAILABLE, source: undefined } })).state).toMatchObject({ kind: 'unreachable' });
    expect(readKindState(reads({ read: { error: BROKEN, source: undefined } })).state).toMatchObject({ kind: 'failed' });
    expect(readKindState(reads({ read: { error: new Error('boom'), source: undefined } })).state).toMatchObject({ kind: 'failed' });
  });

  // A refusal is the host's FORBIDDEN, which its envelope maps to a 403 (`parseAppError`); either says it, so a read whose envelope carries one and not the other is still a list the user may not read.
  it('files a refusal by its code or by its status: FORBIDDEN is denied whatever status the envelope carries, and so is a 403 whatever its code', () => {
    const byCode = envelope(500, 'omniview:internal', 'FORBIDDEN');
    const byStatus = envelope(403, 'omniview:resource/forbidden', 'INTERNAL');

    expect(readKindState(reads({ read: { error: byCode, source: undefined } })).state).toMatchObject({ kind: 'denied' });
    expect(readKindState(reads({ read: { error: byStatus, source: undefined } })).state).toMatchObject({ kind: 'denied' });
    expect(readKindState(reads({ read: { error: envelope(500, 'omniview:internal', 'INTERNAL'), source: undefined } })).state).toMatchObject({ kind: 'failed' });
  });

  it('ignores a cancelled read: the runtime cancels on every change of the connection, and that is not a failure', () => {
    expect(readKindState(reads({ read: { error: 'cancelled', source: undefined } })).state).toEqual({ kind: 'loading' });
    expect(readKindState(reads({ read: { error: { name: 'AbortError' }, source: undefined } })).state).toEqual({ kind: 'loading' });
  });

  it('still reports a failed source when the query error is a cancelled read', () => {
    const result = readKindState(reads({ read: { error: 'cancelled', source: forbiddenSource } }));

    expect(result.state).toMatchObject({ kind: 'denied' });
  });

  it('is loaded as soon as there are rows, complete or not', () => {
    expect(readKindState(reads({ rows: 256 }))).toEqual({ state: { kind: 'loaded' }, failure: undefined });
    expect(readKindState(reads({ rows: 5025, complete: true }))).toEqual({ state: { kind: 'loaded' }, failure: undefined });
  });

  it('is empty only when the complete set is empty', () => {
    expect(readKindState(reads({ rows: 0, complete: true })).state).toEqual({ kind: 'empty' });
    expect(readKindState(reads({ rows: 0, complete: false })).state).toEqual({ kind: 'loading' });
  });

  it('is the failure, and never an empty set, when a read failed and there are no rows: an empty reply cannot hide one', () => {
    const result = readKindState(reads({ rows: 0, complete: true, read: { error: UNAVAILABLE, source: undefined } }));

    expect(result.state).toMatchObject({ kind: 'unreachable' });
    expect(result.failure).toBeUndefined();
  });

  it('keeps the rows and reports the failure beside them, rather than replacing the list', () => {
    const result = readKindState(reads({ rows: 256, read: { error: UNAVAILABLE, source: undefined } }));

    expect(result.state).toEqual({ kind: 'loaded' });
    expect(result.failure).toMatchObject({ kind: 'unreachable' });
  });
});
