import type { MatrixHeader } from '@omniviewdev/kit';

import { entriesOf } from '../containers';
import { specOf, type PodSpecSubject } from '../subject';
import { containerVisualKey } from '../visual';

/**
 * The containers of a Pod or of a template as the names of a matrix, by the id of their entry in the tab, in the order of the list of it: the init containers, the containers, the debug containers. Each wears the glyph the window's store has for the
 * container once the page has read the object that holds it, a Pod or a workload, and the generic container glyph before that. A matrix takes the ones it has something to say of.
 */
export function containerHeaders(subject: PodSpecSubject): ReadonlyMap<string, MatrixHeader> {
  return new Map(
    entriesOf(specOf(subject)).map(({ id, kind, container }): [string, MatrixHeader] => {
      const visual = containerVisualKey(subject.addressKey, kind, container.name);
      return [id, { id, label: container.name, visual: { ...(visual === undefined ? {} : { visual }), fallback: 'box' } }];
    }),
  );
}
