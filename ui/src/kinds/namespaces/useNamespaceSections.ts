import { useMemo } from 'react';

import type { KindSections, KindSectionsInput } from '../definition';

import { namespaceSections } from './sections';
import { namespaceReadAt, useNamespaceSummary } from './useNamespaceSummary';

const NONE: KindSections = { sections: [] };

/** The sections a Namespace's Overview adds: what it holds, from the backend, kept as `useNamespaceSummary` keeps it. None until the page can name the Namespace's current version. */
export function useNamespaceSections({ pluginID, record, onRefresh, resolve }: KindSectionsInput): KindSections {
  const { read, retry } = useNamespaceSummary(pluginID, record, onRefresh);
  const namespace = record?.record.reference.address.id;
  return useMemo(() => (namespace === undefined ? NONE : { sections: namespaceSections({ read, namespace, retry, resolve }), readAt: namespaceReadAt(read) }), [read, namespace, retry, resolve]);
}
