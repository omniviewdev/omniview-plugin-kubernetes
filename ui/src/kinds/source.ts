import type { ListFilterSource, ListSource } from '@omniviewdev/runtime/ui/pages/v1';
import { scopeText } from '../sidebar/scope';

import type { KindRow } from './definition';
import type { KindFailureKind } from './state';
import type { KindReadView, KindView } from './useKindRows';

type ListSourceState = ListSource<KindRow>['state'];

const NO_ROWS: readonly never[] = [];
const READY = { kind: 'ready' } as const;
const LOADING = { kind: 'loading' } as const;

/** The words a failure is said in: what the user calls the kind ("Pods"), and the sentence for a list the user may not read. */
type Words = { readonly plural: string; readonly refusal: string };

/**
 * What a connection that is not ready says when the runtime sent no words of its own: the same for every page that reads through the connection, a list or the cluster overview, which takes them from here
 * so that two pages never say two things of one state.
 */
export function connectionSentence(kind: 'needs-sign-in' | 'unreachable' | 'not-found'): string {
  switch (kind) {
    case 'needs-sign-in': return 'The connection needs you to sign in.';
    case 'unreachable': return 'The cluster did not answer.';
    case 'not-found': return 'This connection no longer exists.';
  }
}

/** What each failure means when the runtime sent no words of its own. A refusal is not here: it is never said in the runtime's words, or in words the runtime may have sent (`failed`). */
function sentence(kind: Exclude<KindFailureKind | 'not-found', 'denied'>, plural: string): string {
  switch (kind) {
    case 'needs-sign-in':
    case 'unreachable':
    case 'not-found':
      return connectionSentence(kind);
    case 'unsupported': return `This cluster does not serve ${plural}.`;
    case 'failed': return `${plural} could not be read.`;
  }
}

function failed<TRow extends KindRow>(
  kind: KindFailureKind | 'not-found', message: string | undefined, view: KindView<TRow>, { plural, refusal }: Words, canRetry = true,
): ListSourceState {
  const failure = view.state.kind === 'loaded' ? view.failure : view.state;
  const trace = failure?.kind === kind && failure.traceId ? { traceId: failure.traceId } : undefined;
  // A list the user may not read: asking again cannot change that, so the page offers no Retry (the contract draws one only when the source gives it), and the words are the plugin's own. The runtime's
  // text for a refusal is a fixed one that says nothing, and what a server wrote is not put on the screen, so `message` is not shown.
  if (kind === 'denied') {
    return { kind: 'failed', message: refusal, ...trace };
  }

  const said = message ?? sentence(kind, plural);
  // Where asking again cannot help (a cluster that serves no such type, a connection that is gone) a Retry would be a button that does nothing.
  if (!canRetry || kind === 'unsupported' || kind === 'not-found') {
    return { kind: 'failed', message: said, ...trace };
  }

  return {
    kind: 'failed',
    message: said,
    ...trace,
    retry: () => { void view.retry(); },
  };
}

function stateOf<TRow extends KindRow>(view: KindView<TRow>, words: Words): ListSourceState {
  const { state, failure } = view;
  switch (state.kind) {
    // The page starts a connection it finds stopped (a dev shortcut that 1a.7 removes), so a stopped one is a wait.
    case 'connecting':
    case 'disconnected':
    case 'loading':
      return { kind: 'loading' };
    case 'empty':
      return { kind: 'ready' };
    case 'loaded':
      // A failure that came after rows is kept beside them: the page keeps listing and does not call a refresh an update.
      return failure === undefined ? { kind: 'ready' } : failed(failure.kind, failure.message, view, words);
    case 'unsupported':
      return failed('unsupported', undefined, view, words);
    case 'needs-sign-in':
    case 'denied':
    case 'unreachable':
    case 'not-found':
    case 'failed':
      return failed(state.kind, state.message, view, words);
  }
}

function listWords(view: Pick<KindView<KindRow>, 'namespaced' | 'read'>, plural: string): Words {
  const where = view.namespaced === true ? scopeText(view.read) : 'this cluster';
  return { plural, refusal: `You do not have permission to list ${plural} in ${where}.` };
}

/**
 * A kind's view as the list page's source. `plural` is what the user calls the kind ("Pods"), for the words of a failure. The words of a refusal name what the view says it read (`KindView.read`: the namespaces chosen, the ones a page fell back to when it
 * was refused every namespace, or every namespace while the page reads them all to keep the rows of a few) for a kind that lives in a namespace, and "this cluster" for one that does not (and when the catalog has not said which it is: true of either).
 */
export function kindListSource<TRow extends KindRow>(view: KindView<TRow>, plural: string): ListSource<TRow> {
  return { state: stateOf(view, listWords(view, plural)), rows: view.rows, complete: view.complete, refreshing: view.refreshing, refresh: view.refresh };
}

function unreadyFilterState<TRow extends KindRow>(view: KindReadView<TRow>, plural: string): ListSourceState {
  const { access } = view.filtering;
  const { kind } = view.state;
  if (access !== 'denied' && (kind === 'connecting' || kind === 'disconnected' || (kind === 'loading' && access === 'readable'))) {
    return LOADING;
  }

  const words = listWords(view, plural);
  if (access === 'denied') return failed('denied', undefined, view, words);
  const state = stateOf(view, words);
  if (state.kind === 'failed') return state;
  if (access === 'readable') return LOADING;
  if (view.identityFailure !== undefined) {
    return failed('failed', `The data scope for ${plural} could not be verified.`, view, words, view.identityFailure === 'retry');
  }
  // A stale source with no rows to show is not a failure: its rows are on their way (the live feed is opening again, the first reply has not been placed yet), and the page waits for them and says so once the wait has lasted.
  return access === 'stale' ? LOADING : failed('failed', undefined, view, words);
}

/**
 * Filter lists draw only the rows of an authorized reply: a readable one, and a stale one, the last rows received, which the page keeps on screen and acts on none of. Whatever else the query cache retains is never offered.
 * Rows kept beside a failure are the list's own words for it (`stateOf`); only a list with no rows is its failure.
 */
export function kindFilterListSource<TRow extends KindRow>(view: KindReadView<TRow>, plural: string): ListFilterSource<TRow> {
  const { filtering } = view;
  const replied = filtering.received !== 'none';
  const readable = filtering.access === 'readable' && replied;
  const shown = readable || (filtering.access === 'stale' && replied);
  const state = readable ? READY : shown ? stateOf(view, listWords(view, plural)) : unreadyFilterState(view, plural);
  return {
    state,
    filtering,
    rows: shown ? view.rows : NO_ROWS,
    complete: readable && filtering.enumeration === 'exhausted',
    // A readable list's: a reply that is stale is not one being refreshed (the runtime reports `isSyncing` while the live feed opens again, and the page would hold its Refresh for it, which is how the person asks again).
    refreshing: readable && view.refreshing,
    refresh: state.kind === 'failed' && state.retry !== undefined ? view.retry : view.refresh,
  };
}
