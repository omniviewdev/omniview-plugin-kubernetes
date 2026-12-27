import { useBinding, useConnectionReadiness, type CountsAnswer, type CountsBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { useForgetWhenStopped } from '../overview/useForgetWhenStopped';

import { scopeConstraint, scopeKey, scopeOfKey, type NamespaceScope } from './scope';

export type TypeCountsInput = {
  /** The id the plugin is installed under, which the host tells a contribution. */
  readonly plugin: string;
  /** The connection to count in. Nothing is read while it is absent. */
  readonly connection: string | undefined;
  /** The types to count: one array for as long as they are the same. */
  readonly types: readonly string[];
  /** The namespaces to count in. A type that lives in none is counted whole. */
  readonly scope: NamespaceScope;
};

/**
 * How many objects each type has, or why nobody can say, in one binding that the host keeps current (`useBinding({ source: 'counts' })`): the size of the list that the host holds of the type, for a page or for the graph,
 * and what the cluster said once for a type that nobody lists. The readers that ask for the same types and namespaces share one view, so what one of them holds another has in its first render. The rows of a connection that
 * is being checked stay.
 */
export function useTypeCounts({ plugin, connection, types, scope }: TypeCountsInput): CountsAnswer | undefined {
  const choice = scopeKey(scope);
  const binding = useMemo<CountsBinding | undefined>(() => {
    const constraint = scopeConstraint(scopeOfKey(choice));
    return connection === undefined ? undefined : { source: 'counts', plugin, connection, types, ...(constraint === undefined ? {} : { scope: constraint }) };
  }, [plugin, connection, types, choice]);
  const { data } = useBinding(binding);
  const { phase } = useConnectionReadiness({ pluginID: plugin, connectionID: connection ?? '', enabled: connection !== undefined });
  // The sidebar stands while the overview does not: a connection that stops then takes what the overview holds of it too.
  useForgetWhenStopped(connection, phase);
  const [held, hold] = useState<{ readonly binding: CountsBinding | undefined; readonly data: CountsAnswer } | undefined>(undefined);
  if (data !== undefined && (held?.data !== data || held.binding !== binding)) {
    hold({ binding, data });
  }

  return data ?? (phase === 'checking' && held?.binding === binding ? held?.data : undefined);
}
