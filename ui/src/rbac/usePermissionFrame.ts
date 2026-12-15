import { useConnectionMetadata } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import { readFact, type Fact } from '../overview/facts';

import type { PermissionContext, PermissionQuery, PermissionRow } from './read';
import { usePermissionWindow, type Failure, type ReadWindow, type WindowView } from './usePermissionWindow';

type Terminal = Exclude<Failure, 'failed'>;
type FrameContext = PermissionContext & { readonly watchRevision?: string };

interface Revisions {
  readonly generation?: string;
  readonly inventory?: string;
  readonly watchRevision?: string;
}

interface Acquisition extends Revisions {
  readonly authority: string;
  readonly attempt: number;
}

interface Fence extends Acquisition {
  readonly epoch: number;
  readonly expectedInventory?: string;
  readonly expectedWatch?: string;
  readonly refusal?: { readonly query: PermissionQuery; readonly failure: Terminal; readonly inventory?: string };
}

interface Frame<TQuery, TRow extends PermissionRow, TContext extends FrameContext> {
  readonly trust: string;
  readonly attempt: number;
  readonly query: TQuery;
  readonly urlQuery?: TQuery;
  readonly resourceView?: WindowView<TRow, TContext>;
  readonly urlView?: WindowView<TRow, TContext>;
  readonly failure?: 'failed';
}

interface Options<TQuery extends PermissionQuery, TRow extends PermissionRow, TContext extends FrameContext> extends Acquisition {
  readonly query: TQuery;
  readonly urlQuery?: TQuery;
  readonly read: ReadWindow<TQuery, TRow, TContext>;
  readonly collapsed: ReadonlySet<string>;
}

const noGroups: ReadonlySet<string> = new Set();

function currentRevision(fact: Fact | undefined) {
  return fact?.state === 'current' && typeof fact.value === 'string' && fact.value !== '' ? fact.value : undefined;
}

export function usePermissionMetadata(pluginID: string, connectionID: string | undefined, workload = false, enabled = true) {
  const metadata = useConnectionMetadata({ pluginID, connectionID, enabled });
  const observed = metadata.supported === true && metadata.snapshot?.connectionID === connectionID ? metadata.snapshot : undefined;
  const inventoryFact = observed && readFact(metadata, 'kubernetes.discovery.inventory_revision');
  const watchFact = observed && workload ? readFact(metadata, 'kubernetes.rbac.workload_revision') : undefined;
  const inventory = currentRevision(inventoryFact);
  const watchRevision = currentRevision(watchFact);
  const unavailable = metadata.supported === false || (metadata.supported === true && !metadata.transportAvailable)
    || (metadata.error !== undefined && metadata.error !== null) || (metadata.snapshot !== undefined && !observed)
    || (inventory === undefined && inventoryFact !== undefined && inventoryFact.state !== 'loading')
    || (watchRevision === undefined && watchFact !== undefined && watchFact.state !== 'loading');
  return { generation: observed?.generation, inventory, watchRevision, unavailable };
}

function newFence({ authority, attempt, generation, inventory, watchRevision }: Acquisition, epoch: number): Fence {
  return { authority, epoch, attempt, generation, inventory, watchRevision, expectedInventory: inventory, expectedWatch: watchRevision };
}

function terminal(failure: Failure | undefined): Terminal | undefined {
  return failure === 'failed' ? undefined : failure;
}

// A permission action can already cover a watch revision that metadata has not
// delivered yet. Only counters within the same opaque watch epoch are ordered.
export function supersedes(observed: string, accepted: string) {
  if (observed === accepted) return false;
  const observedSeparator = observed.indexOf(':');
  const acceptedSeparator = accepted.indexOf(':');
  return observedSeparator === -1 || observedSeparator !== acceptedSeparator
    || observed.slice(0, observedSeparator) !== accepted.slice(0, acceptedSeparator)
    || BigInt(observed.slice(observedSeparator + 1)) > BigInt(accepted.slice(acceptedSeparator + 1));
}

/** Publish one frame for the two domains, including empty and error outcomes.
 * As with query placeholder data, only a settled result under the same trust
 * key can substitute while the next selection reads. It carries no live cursor. */
export function usePermissionFrame<TQuery extends PermissionQuery, TRow extends PermissionRow, TContext extends FrameContext>(options: Options<TQuery, TRow, TContext>) {
  const { authority, query, urlQuery, attempt, read, collapsed, generation, inventory, watchRevision } = options;
  const [fence, setFence] = useState(() => newFence(options, 0));
  const [settled, setSettled] = useState<Frame<TQuery, TRow, TContext>>();
  const newScope = fence.authority !== authority || (generation !== undefined && fence.generation !== undefined && generation !== fence.generation);
  const scope = newScope ? newFence(options, fence.epoch + 1) : fence;
  const retry = scope.attempt !== attempt;
  const knownInventory = inventory ?? (retry ? undefined : scope.inventory);
  const knownWatch = watchRevision ?? (retry ? undefined : scope.watchRevision);
  const expectedInventory = retry ? inventory : scope.expectedInventory;
  const expectedWatch = retry ? watchRevision : scope.expectedWatch;
  const blocked = !retry && scope.refusal?.query === query ? scope.refusal : undefined;
  const trust = `${scope.epoch}:${authority}`;

  const resources = usePermissionWindow(trust, blocked ? undefined : query, expectedInventory, attempt, read, collapsed);
  const resourceView = resources.current?.view;
  const previous = settled?.trust === trust ? settled : undefined;
  // Mode and API groups do not change the URL query. Keep that acquisition when
  // possible, but use the new resource window to authorize every new URL query.
  const basis = resourceView ?? (!resources.current && previous?.attempt === attempt && previous.urlQuery === urlQuery ? previous.resourceView : undefined);
  const requestURLs = !blocked && basis && basis.urlCount > 0 ? urlQuery : undefined;
  const urlContext = requestURLs && basis?.context;
  const urlAuthority = urlContext ? JSON.stringify([trust, urlContext.rulesRevision, urlContext.watchRevision]) : trust;
  const urls = usePermissionWindow(urlAuthority, requestURLs, requestURLs && basis?.catalogRevision, attempt, read, noGroups);
  const urlView = urls.current?.view;

  const resourceFailure = resources.current?.failure;
  const urlFailure = urls.current?.failure;
  const problem = terminal(resourceFailure) ?? terminal(urlFailure)
    ?? (resourceView && urlView && resourceView.context?.rulesRevision !== urlView.context?.rulesRevision ? 'reset' : undefined);
  const mayRebase = (blocked?.failure ?? problem ?? 'reset') === 'reset';
  const earlier = previous?.resourceView;
  const catalog = resourceView?.catalogRevision ?? earlier?.catalogRevision ?? expectedInventory ?? blocked?.inventory ?? scope.inventory;
  const proof = resourceView?.context?.watchRevision ?? earlier?.context?.watchRevision;
  const urlProof = urlView?.context?.watchRevision;
  const wrongCatalog = knownInventory !== undefined && catalog !== undefined && catalog !== knownInventory;
  const seenWatchChange = scope.watchRevision !== undefined && scope.watchRevision !== knownWatch;
  const wrongWatch = knownWatch !== undefined && (
    (proof === undefined ? expectedWatch !== knownWatch && !!(resourceView || earlier || seenWatchChange) : supersedes(knownWatch, proof))
    || (urlProof !== undefined && supersedes(knownWatch, urlProof)));
  // A first observation is a baseline, not a new acquisition. If it arrives
  // during a read, compare it to the reply before publishing any evidence.
  const rebaseCatalog = mayRebase && wrongCatalog && expectedInventory !== knownInventory;
  const rebaseWatch = mayRebase && wrongWatch && expectedWatch !== knownWatch;
  const rebase = rebaseCatalog || rebaseWatch;
  const refusal = rebase ? undefined : blocked?.failure ?? problem ?? (resourceView && (wrongCatalog || wrongWatch) ? 'reset' : undefined);
  const revoke = !blocked && refusal !== undefined;
  const knownGeneration = generation ?? scope.generation;
  if (scope !== fence || scope.attempt !== attempt || scope.generation !== knownGeneration || scope.inventory !== knownInventory
    || scope.watchRevision !== knownWatch || scope.refusal !== blocked || rebase || revoke) {
    setFence({ authority, attempt, generation: knownGeneration, inventory: knownInventory, watchRevision: knownWatch,
      expectedInventory: rebaseCatalog ? knownInventory : expectedInventory, expectedWatch: rebaseWatch ? knownWatch : expectedWatch,
      epoch: scope.epoch + (rebase || revoke ? 1 : 0), refusal: revoke ? { query, failure: refusal, inventory: catalog } : rebase ? undefined : blocked });
  }
  const earlierProof = earlier?.context?.watchRevision;
  const earlierCovered = knownWatch === undefined || (earlierProof === undefined ? expectedWatch === knownWatch : !supersedes(knownWatch, earlierProof));
  const compatible = !refusal && !rebase && previous && (!earlier || (earlierCovered
    && (!resourceView || (earlier.catalogRevision === resourceView.catalogRevision
      && earlier.context?.rulesRevision === resourceView.context?.rulesRevision))));
  const ready = !refusal && !rebase && resources.current && (!requestURLs || urls.current);
  const failure = resourceFailure === 'failed' || urlFailure === 'failed' ? 'failed' : undefined;
  let completed: Frame<TQuery, TRow, TContext> | undefined;
  if (ready) {
    if (previous && previous.query === query && previous.attempt === attempt && previous.urlQuery === requestURLs
      && previous.resourceView === resourceView && previous.urlView === urlView && previous.failure === failure) {
      completed = previous;
    } else {
      completed = { trust, query, attempt, urlQuery: requestURLs, resourceView, urlView, failure };
      setSettled(completed);
    }
  } else if (settled && !compatible) {
    setSettled(undefined);
  }
  const shown = completed ?? (compatible ? previous : undefined);
  return {
    query: shown?.query ?? query,
    resourceView: shown?.resourceView,
    urlView: shown?.urlView,
    failure: refusal ?? shown?.failure,
    awaiting: !refusal && !completed,
    resourceNext: completed && !failure && resourceView?.nextCursor ? resources.next : undefined,
    resourceRange: completed && !failure && resourceView ? resources.range : undefined,
    urlNext: completed && !failure && urlView?.nextCursor ? urls.next : undefined,
    fold: resources.fold,
  };
}
