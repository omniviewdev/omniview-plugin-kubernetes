import type { CopyDraft } from './copying';
import type { Choice } from './views/choice';
import type { ReleaseName } from './views/facts';
import type { Strategy } from './views/operations';

/** What a person chose and typed for an upgrade or an install that was started. */
export type Draft = { readonly choice: Choice; readonly text: string; readonly strategy?: Strategy | undefined; /** What an install takes from another release. */ readonly copy?: CopyDraft | undefined };

// The run opens in the place of the page, and `Plan again` leads back to it. Values can hold what is secret, so this is the memory of the window alone:
// one draft for each release, which ends when its run succeeds, when an upgrade is begun anew, when others came after it, or after a time.
const MOST = 8;
/** Longer than a change takes that waits an hour before, during and after it. */
const HELD_FOR = 4 * 3_600_000;
const drafts = new Map<string, { readonly draft: Draft; readonly ends: ReturnType<typeof setTimeout> }>();
function drop(key: string) {
  clearTimeout(drafts.get(key)?.ends);
  drafts.delete(key);
}
const keyOf = (connection: string | undefined, { namespace, name }: ReleaseName) => JSON.stringify([connection, namespace, name]);

export function keepDraft(connection: string | undefined, release: ReleaseName, draft: Draft) {
  const key = keyOf(connection, release);
  drop(key);
  drafts.set(key, { draft, ends: setTimeout(() => { drop(key); }, HELD_FOR) });
  for (const oldest of [...drafts.keys()].slice(0, -MOST)) drop(oldest);
}
export const draftOf = (connection: string | undefined, release: ReleaseName) => drafts.get(keyOf(connection, release))?.draft;
export const dropDraft = (connection: string | undefined, release: ReleaseName) => { drop(keyOf(connection, release)); };
