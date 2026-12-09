import { useState } from 'react';

// How many times a text has changed, for the key that covers a credential again when it does. A key cannot carry the credential, nor a digest of it: two credentials can have one digest, and the digest of a short one is the credential, found by trying. So the key
// carries this count, which says that the text is not the one it was, found by comparing the texts, and says nothing of what either is.

type Seen = { readonly text: string | undefined; readonly revision: number };

/**
 * The number of times `text` has changed since the part that asks was drawn first (none: nothing, and a text that comes back is a change). The comparison is exact. The count moves in the draw that carries the new text: React draws this part again, as it is
 * done, before anything is drawn, so no draw has the new text beside the old count, and the part that is keyed by the count is covered in the very draw that says the new text. The text it keeps is the one the caller's model keeps already; it is let go with the part, and
 * with a text that is gone.
 */
export function useRevision(text: string | undefined): number {
  const [seen, setSeen] = useState<Seen>(() => ({ text, revision: 0 }));
  if (seen.text === text) {
    return seen.revision;
  }

  const next: Seen = { text, revision: seen.revision + 1 };
  setSeen(next);
  return next.revision;
}
