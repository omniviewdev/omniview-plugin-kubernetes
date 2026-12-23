import { useMemo, type ReactNode } from 'react';

import type { ReferencedObjects } from './env';
import { ObjectVisualContext, type ObjectVisualOf } from './objectVisual';
import { objectVisualKey } from './visual';

/** What the objects the tab read know of their addresses, for what is drawn under it (`objectVisual.ts`). */
export function ObjectVisualProvider({ objects, children }: { readonly objects: ReferencedObjects; readonly children: ReactNode }) {
  const of = useMemo<ObjectVisualOf>(
    () => (kind, name) => {
      const read = kind === 'ConfigMap' ? objects.configMaps : kind === 'Secret' ? objects.secrets : undefined;
      return read?.state === 'ready' ? objectVisualKey(read.facts?.get(name)?.addressKey) : undefined;
    },
    [objects],
  );
  return <ObjectVisualContext.Provider value={of}>{children}</ObjectVisualContext.Provider>;
}
