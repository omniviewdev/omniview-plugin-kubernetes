import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';

import { containerVisualKey } from './visual';

// A container is a part of the object that holds it, a Pod or the workload that makes Pods, and the window's store resolves its visual (the project of its image, a person's own rule) under the key of that part. The key is made in one place, so that every
// place that draws a container asks the store the same question and the answer a person set is the answer everywhere.

describe('the key of the visual of a container', () => {
  it('is the part of the object that holds it, named by the category the backend gives that kind of container', () => {
    expect(containerVisualKey('address:x', 'regular', 'api')).toBe(resourceVisualKey('address:x', ['container', 'api']));
    expect(containerVisualKey('address:x', 'init', 'migrate')).toBe(resourceVisualKey('address:x', ['initContainer', 'migrate']));
    expect(containerVisualKey('address:x', 'ephemeral', 'debugger')).toBe(resourceVisualKey('address:x', ['ephemeralContainer', 'debugger']));
  });

  it('is none until the object has an address, which the page reads with the object', () => {
    expect(containerVisualKey(undefined, 'regular', 'api')).toBeUndefined();
  });

  it('tells two containers of one name apart by their kind: an init container and a container may be called alike', () => {
    expect(containerVisualKey('address:x', 'regular', 'app')).not.toBe(containerVisualKey('address:x', 'init', 'app'));
  });
});
