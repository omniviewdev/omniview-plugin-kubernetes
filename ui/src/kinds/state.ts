import { ErrorTypes, isCancelledError, parseAppError, type ConnectionReadinessPhase, type HostSourceStatus } from '@omniviewdev/runtime/ui/v1';

// What a kind's list says about the connection and the read, mapped from what the runtime hooks return (docs/ui-next/status/1a.2.md has the capture from the real host). It is the
// same for every kind: the type the list reads is the one thing the catalog is asked for. The runtime reports a connection through `useConnectionReadiness`, and a read through the
// errors of the catalog, the target and the collection, and the status of the collection's source.

export type KindFailureKind = 'needs-sign-in' | 'denied' | 'unreachable' | 'unsupported' | 'failed';

export type KindFailure = {
  readonly kind: KindFailureKind;
  /** The runtime's own sanitized text; the kind is what a page words. */
  readonly message?: string;
};

/** What the body of the list shows. */
export type KindState =
  /** The runtime checks or starts the connection. */
  | { readonly kind: 'connecting' }
  /** The connection is stopped. A read never starts it: the caller offers Connect (plan D4). */
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'needs-sign-in'; readonly message?: string }
  | { readonly kind: 'denied'; readonly message?: string }
  | { readonly kind: 'unreachable'; readonly message?: string }
  /** The runtime knows no such connection (removed while the page was open). */
  | { readonly kind: 'not-found'; readonly message?: string }
  /** The connection is fine and the read failed for another reason. */
  | { readonly kind: 'failed'; readonly message?: string }
  /** The cluster does not serve the type. */
  | { readonly kind: 'unsupported' }
  /** Connected; the catalog, the target or the first rows are on their way. */
  | { readonly kind: 'loading' }
  /** The complete set is empty. */
  | { readonly kind: 'empty' }
  /** There are rows, complete or not. */
  | { readonly kind: 'loaded' };

/** What the runtime hooks returned, as plain data. An `error` of `null` or `undefined` is no error. */
export type KindReads = {
  readonly phase: ConnectionReadinessPhase;
  /** `useConnectionReadiness().message`. */
  readonly message: string | undefined;
  readonly catalog: { readonly loaded: boolean; readonly offersType: boolean; readonly error: unknown };
  readonly target: { readonly error: unknown };
  /** The collection: its query error, and the status of its source. */
  readonly read: { readonly error: unknown; readonly source: HostSourceStatus | undefined };
  /** Rows available to show: the first set, or the complete set. */
  readonly rows: number;
  readonly complete: boolean;
};

const WHOLE = { failure: undefined } as const;

/**
 * How an error files, by the status the host's error carries (`parseAppError` decodes what Wails and the SDK deliver). A refusal is the host's FORBIDDEN, which it maps to a 403: either says it. A cancelled
 * read is no failure: the runtime cancels every read of a connection that changes.
 */
export function kindFailure(error: unknown): KindFailure | undefined {
  if (error === null || error === undefined || isCancelledError(error)) {
    return undefined;
  }

  const { type, status, code, recovery, detail } = parseAppError(error);
  // The server did not answer: the host says so by its type, its status, or by asking for a reconnect.
  const unanswered = recovery === 'reconnect' || type === ErrorTypes.CONNECTION_FAILED || type === ErrorTypes.RESOURCE_TIMEOUT || status === 502 || status === 503 || status === 504;
  const kind: KindFailureKind
    = status === 401 ? 'needs-sign-in'
      : status === 403 || code === 'FORBIDDEN' ? 'denied'
        : status === 501 ? 'unsupported'
          : unanswered ? 'unreachable'
            : 'failed';
  return { kind, message: detail };
}

/** A source that fails after it opened says so in its status, not in the error of the query. */
const sourceError = (source: HostSourceStatus | undefined): unknown => (source?.state === 'failed' ? source.error : undefined);

/** The runtime's first read failure, before any row projection. */
export function kindReadFailure({ catalog, target, read }: Pick<KindReads, 'catalog' | 'target' | 'read'>): KindFailure | undefined {
  return kindFailure(catalog.error) ?? kindFailure(target.error) ?? kindFailure(read.error) ?? kindFailure(sourceError(read.source));
}

/** The states a connection that is not ready can be in: what its phase says. */
export type ConnectionState = Extract<KindState, { readonly kind: 'connecting' | 'disconnected' | 'needs-sign-in' | 'denied' | 'not-found' | 'unreachable' }>;

/**
 * What the phase of the connection says, and nothing else: the state of a connection that is not ready, in the words of the lists. A connection that is ready says nothing here, because what it holds is
 * decided by what is read. The cluster overview asks this alone (it lists no kind to ask `readKindState` for), and `readKindState` begins with it, so the two never say two things.
 */
export function connectionState(phase: ConnectionReadinessPhase, message: string | undefined): ConnectionState | undefined {
  switch (phase) {
    case 'checking':
    case 'connecting':
      return { kind: 'connecting' };
    case 'disconnected':
      return { kind: 'disconnected' };
    case 'unauthorized':
      return { kind: 'needs-sign-in', message };
    case 'forbidden':
      return { kind: 'denied', message };
    case 'not-found':
      return { kind: 'not-found', message };
    case 'error':
      return { kind: 'unreachable', message };
    case 'connected':
      return undefined;
  }
}

/**
 * The state of the body, and the failure to show beside rows that are kept. A failure with rows does not replace the list (plan 1.4);
 * without rows it is the state. Nothing is read before the connection is ready: an old error or count never speaks for a connection
 * the runtime has since replaced.
 */
export function readKindState(reads: KindReads): { readonly state: KindState; readonly failure: KindFailure | undefined } {
  const connection = connectionState(reads.phase, reads.message);
  if (connection !== undefined) {
    return { state: connection, ...WHOLE };
  }

  const failure = kindReadFailure(reads);
  if (failure !== undefined) {
    return reads.rows > 0 ? { state: { kind: 'loaded' }, failure } : { state: { kind: failure.kind, message: failure.message }, ...WHOLE };
  }

  if (reads.catalog.loaded && !reads.catalog.offersType) {
    return { state: { kind: 'unsupported' }, ...WHOLE };
  }

  if (reads.rows > 0) {
    return { state: { kind: 'loaded' }, ...WHOLE };
  }

  return { state: reads.complete ? { kind: 'empty' } : { kind: 'loading' }, ...WHOLE };
}
