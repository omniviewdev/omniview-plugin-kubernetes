import { ErrorTypes, isCancelledError, parseAppError, type ConnectionReadinessPhase, type DataState, type HostSourceStatus } from '@omniviewdev/runtime/ui/v2';

// What a kind's list says about the connection and the read, mapped from what the runtime hooks return (docs/ui-next/status/1a.2.md has the capture from the real host). It is the
// same for every kind: the type the list reads is the one thing the catalog is asked for. The runtime reports a connection through `useConnectionReadiness`, and a read through the
// errors of the catalog and the target, and through what the read itself says: the state of a binding (`stateFailure`), or the error and the source status of a collection that is read through `useResources` (`readFailure`).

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
  /** The resolved target of the read, for a chain that resolves one itself; a binding's chain has none, because the host resolves the target when it opens the view. */
  readonly target?: { readonly error: unknown } | undefined;
  /** What the read itself says went wrong, already filed: `stateFailure` of a binding's state, or `readFailure` of a collection's error and source status. */
  readonly read: { readonly failure: KindFailure | undefined };
  /** Rows available to show: the first page, or the complete set. */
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

/**
 * What a collection read through `useResources` says went wrong: the error of its query, or the error its source status holds (a source that fails after it opened says so in its status, not in the error of the query).
 */
export function readFailure(error: unknown, source: HostSourceStatus | undefined): KindFailure | undefined {
  return kindFailure(error) ?? kindFailure(source?.state === 'failed' ? source.error : undefined);
}

/**
 * What the state of a binding says went wrong, in the words the host tells it (`DataState`): the code and the host's own sentence, never a plugin's text. A denial is a refusal, except a code that says the person must sign in; a source that cannot be reached
 * is unreachable; a binding the host refuses for a type that no catalog holds is unsupported; every other failure is a failure. A phase that is no failure says nothing.
 */
export function stateFailure({ phase, error }: DataState): KindFailure | undefined {
  switch (phase) {
    case 'denied':
      return { kind: error?.code === 'UNAUTHORIZED' ? 'needs-sign-in' : 'denied', message: error?.message };
    case 'unavailable':
      return { kind: 'unreachable', message: error?.message };
    case 'failed':
    case 'not-found':
    case 'replaced':
      return { kind: error?.code === 'UNSUPPORTED' ? 'unsupported' : 'failed', message: error?.message };
    case 'idle':
    case 'loading':
    case 'ready':
      return undefined;
  }
}

/** The runtime's first read failure, before any row projection. */
export function kindReadFailure({ catalog, target, read }: Pick<KindReads, 'catalog' | 'target' | 'read'>): KindFailure | undefined {
  return kindFailure(catalog.error) ?? kindFailure(target?.error) ?? read.failure;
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
