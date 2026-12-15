import { useMemo } from 'react';

import type { KindSectionsInput } from '../definition';
import type { OverviewSection } from '../detail/overview';

import { namespaceSections } from './sections';
import { useNamespaceSummary } from './useNamespaceSummary';

const NONE: readonly OverviewSection[] = [];

/** The sections a Namespace's Overview adds: what it holds, from the backend, kept as `useNamespaceSummary` keeps it. None until the page can name the Namespace's current version. */
export function useNamespaceSections({ pluginID, history, record }: KindSectionsInput): readonly OverviewSection[] {
  const { read, retry } = useNamespaceSummary(pluginID, history, record);
  const namespace = record?.record.reference.address.id;
  return useMemo(() => (namespace === undefined ? NONE : namespaceSections({ read, namespace, retry })), [read, namespace, retry]);
}
