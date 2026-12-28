import type { CopyDraft } from './copying';
import type { Choice } from './views/choice';
import type { ReleaseName } from './views/facts';
import type { Strategy } from './views/operations';

/** What a person chose and typed for an upgrade or an install that was started. */
export type Draft = { /** The plan that was started with it. */ readonly plan: string; readonly choice: Choice; readonly text: string; readonly strategy?: Strategy | undefined; /** What an install takes from another release. */ readonly copy?: CopyDraft | undefined };

// The run opens in the place of the page, and `Plan again` leads back to it. Values can hold what is secret, so this is the memory of the window alone:
// one draft for each release, which ends when its run succeeds, when an upgrade is begun anew, when others came after it, or after a time.
const MOST = 8;
/** Longer than a change takes that waits an hour before, during and after it. */
const HELD_FOR = 4 * 3_600_000;
const drafts = new Map<string, { readonly draft: Draft; readonly ends: ReturnType<typeof setTimeout> }>();
/** The plans whose draft had typed values and is gone: of them nothing else is kept. */
const gone = new Set<string>();
function drop(key: string) {
  const held = drafts.get(key);
  if (!held) return;
  clearTimeout(held.ends);
  drafts.delete(key);
  if (held.draft.text.trim()) gone.add(held.draft.plan);
  for (const oldest of [...gone].slice(0, -MOST)) gone.delete(oldest);
}
/** Whether it is known that values were typed for this plan and are not held any more. */
export const typedGone = (plan: string) => gone.has(plan);
const keyOf = (connection: string | undefined, { namespace, name }: ReleaseName) => JSON.stringify([connection, namespace, name]);

export function keepDraft(connection: string | undefined, release: ReleaseName, draft: Draft) {
  const key = keyOf(connection, release);
  drop(key);
  drafts.set(key, { draft, ends: setTimeout(() => { drop(key); }, HELD_FOR) });
  for (const oldest of [...drafts.keys()].slice(0, -MOST)) drop(oldest);
}
export const draftOf = (connection: string | undefined, release: ReleaseName) => drafts.get(keyOf(connection, release))?.draft;
export const dropDraft = (connection: string | undefined, release: ReleaseName) => { drop(keyOf(connection, release)); };
