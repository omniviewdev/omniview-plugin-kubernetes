import { ResourceGlyph } from '@omniviewdev/kit';
import { useWatchedVisual } from '@omniviewdev/runtime/ui/v2';

import type { Connection, ObjectRef } from './facts';
import { glyphOf } from './objects';

/** An object on a card: a workload with the logo of what it runs and its kind as a small sign, everything else by its kind. No open list has its row, so the window is asked for it here. */
export function ObjectMark({ connection, of }: { readonly connection: Connection; readonly of: ObjectRef }) {
  const visual = connection.logo?.(of);
  useWatchedVisual(visual);
  return <ResourceGlyph {...glyphOf(connection, of)} visual={visual} marked size={20} decorative />;
}
