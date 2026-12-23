import { useMemo } from 'react';

import { KIND_TYPES, KINDS } from '../kinds';

import { shellCount, type SidebarCounts } from './count';
import type { NamespaceScope } from './scope';
import { useTypeCounts } from './useTypeCounts';

const NO_COUNTS: SidebarCounts = new Map();

export type SidebarCountsInput = {
  readonly plugin: string;
  readonly connection: string | undefined;
  /** The namespaces the person chose (`ContextV1.scope`). */
  readonly scope: NamespaceScope;
};

/** The counts of the sidebar's entries, by the id of the page each entry opens, in one binding for every kind, whichever groups are open. The same map until a count changes. */
export function useSidebarCounts({ plugin, connection, scope }: SidebarCountsInput): SidebarCounts {
  const counts = useTypeCounts({ plugin, connection, types: KIND_TYPES, scope });
  return useMemo(() => {
    if (counts === undefined) {
      return NO_COUNTS;
    }

    const rows = new Map(counts.rows.map((row) => [row.type, row]));
    return new Map(KINDS.flatMap(({ page, type }) => {
      const row = rows.get(type);
      return row === undefined ? [] : [[page, shellCount(row)] as const];
    }));
  }, [counts]);
}
