import { resourceVisualKey } from '@omniviewdev/runtime/ui/v2';

import type { ContainerKind } from './containers';

// A container is a part of the object that holds it, a Pod or the workload that makes Pods, and the window's store resolves its visual (the logo of its image's project, a rule a person wrote) under the key of that part. The key is made here and nowhere
// else: every place that draws a container, a list, a header, the name of a matrix, a table, a menu, asks the store this question, so what a person set for a container is what every place draws.

/** The part category the backend gives each kind of container: a container's key is its object's with `#<category>/<name>`. */
const PART_CATEGORY: Readonly<Record<ContainerKind, 'container' | 'initContainer' | 'ephemeralContainer'>> = { regular: 'container', init: 'initContainer', ephemeral: 'ephemeralContainer' };

/** The key of the visual of a container, or none until the page has read the object it is a part of and so knows its address. */
export function containerVisualKey(addressKey: string, kind: ContainerKind, name: string): string;
export function containerVisualKey(addressKey: string | undefined, kind: ContainerKind, name: string): string | undefined;
export function containerVisualKey(addressKey: string | undefined, kind: ContainerKind, name: string): string | undefined {
  return addressKey === undefined ? undefined : resourceVisualKey(addressKey, [PART_CATEGORY[kind], name]);
}

/** The key of the visual of the object that holds the containers: the Pod's, or the workload's. Its own visual is what the entry that stands for it wears. */
export const objectVisualKey = (addressKey: string | undefined): string | undefined => (addressKey === undefined ? undefined : resourceVisualKey(addressKey));
