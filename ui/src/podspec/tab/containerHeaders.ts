import type { MatrixHeader } from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';

import { PART_CATEGORY } from '../../pod/overview/model';
import { entryIdOf, type ContainerKind } from '../containers';
import { specOf, type PodSpecSubject } from '../subject';

/**
 * The containers of a Pod or of a template as the names of a matrix, by the id of their entry in the tab, in the order of the list of it: the init containers, the containers, the debug containers. Each wears the glyph the window's store has for the
 * container once the Pod has an address, and the generic container glyph before that and for a template. A matrix takes the ones it has something to say of.
 */
export function containerHeaders(subject: PodSpecSubject): ReadonlyMap<string, MatrixHeader> {
  const spec = specOf(subject);
  const lists: ReadonlyArray<readonly [ContainerKind, typeof spec.containers]> = [['init', spec.initContainers], ['regular', spec.containers], ['ephemeral', spec.ephemeralContainers]];
  const key = subject.mode === 'pod' ? subject.addressKey : undefined;
  return new Map(
    lists.flatMap(([kind, containers]) =>
      (containers ?? []).map((container): [string, MatrixHeader] => {
        const id = entryIdOf(kind, container.name);
        return [id, { id, label: container.name, visual: { ...(key === undefined ? {} : { visual: resourceVisualKey(key, [PART_CATEGORY[kind], container.name]) }), fallback: 'box' } }];
      }),
    ),
  );
}
