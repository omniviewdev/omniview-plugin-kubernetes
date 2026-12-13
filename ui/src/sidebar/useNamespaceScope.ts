import type { ScopeSelectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { namespaceScopeOf, scopeKey, scopeOfKey, type NamespaceScope } from './scope';

/**
 * What the person chose of the namespaces in the connection a page is read in (`ContextV1.scope`), as the scope the page reads: undefined for every namespace (nothing is chosen, or the host predates the choice), else the chosen few.
 *
 * One value for one choice. The host may hand a new array that says the same choice at every render, and a read that is asked for another scope opens its source again, so the value is held by the key of what it says
 * (`scopeKey`) and a render that changes nothing hands the page the object it had.
 */
export function useNamespaceScope(selection: readonly ScopeSelectionV1[] | undefined): NamespaceScope | undefined {
  const key = scopeKey(namespaceScopeOf(selection));
  return useMemo(() => {
    const scope = scopeOfKey(key);
    return scope.kind === 'all' ? undefined : scope;
  }, [key]);
}
