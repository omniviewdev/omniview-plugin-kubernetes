import type { MatrixHeader } from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';

import { PART_CATEGORY } from '../../pod/overview/model';
import { entriesOf } from '../containers';
import { specOf, type PodSpecSubject } from '../subject';

/**
 * The containers of a Pod or of a template as the names of a matrix, by the id of their entry in the tab, in the order of the list of it: the init containers, the containers, the debug containers. Each wears the glyph the window's store has for the
 * container once the Pod has an address, and the generic container glyph before that and for a template. A matrix takes the ones it has something to say of.
 */
export function containerHeaders(subject: PodSpecSubject): ReadonlyMap<string, MatrixHeader> {
  const key = subject.mode === 'pod' ? subject.addressKey : undefined;
  return new Map(
    entriesOf(specOf(subject)).map(({ id, kind, container }): [string, MatrixHeader] => [
      id,
      { id, label: container.name, visual: { ...(key === undefined ? {} : { visual: resourceVisualKey(key, [PART_CATEGORY[kind], container.name]) }), fallback: 'box' } },
    ]),
  );
}
