import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

/**
 * The reference the tabs read the history for, held for as long as it names the same object. The page makes a new one each time it renews its record (a watch event, a refetch), and a record that is renewed is not another object: a tab that read
 * again for it would read the history for no change in the history.
 */
export function useNamed(reference: ResourceReference | undefined): ResourceReference | undefined {
  const [held, setHeld] = useState(reference);
  if (held === reference || (held !== undefined && reference !== undefined && held.incarnation === reference.incarnation && JSON.stringify(held.address) === JSON.stringify(reference.address))) {
    return held;
  }

  setHeld(reference);
  return reference;
}
