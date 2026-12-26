import type { CopyDraft } from './copying';
import type { Choice } from './views/choice';
import type { ReleaseName } from './views/facts';
import type { Strategy } from './views/operations';

/** What a person chose and typed for an upgrade or an install that was started. */
export type Draft = { readonly choice: Choice; readonly text: string; readonly strategy?: Strategy | undefined; /** What an install takes from another release. */ readonly copy?: CopyDraft | undefined };

// The run opens in the place of the page, and `Plan again` leads back to it. Values can hold what is secret, so this is the memory of the window alone:
// one draft for each release, which ends when its run succeeds or when an upgrade is begun anew.
const drafts = new Map<string, Draft>();
const keyOf = (connection: string | undefined, { namespace, name }: ReleaseName) => JSON.stringify([connection, namespace, name]);

export const keepDraft = (connection: string | undefined, release: ReleaseName, draft: Draft) => { drafts.set(keyOf(connection, release), draft); };
export const draftOf = (connection: string | undefined, release: ReleaseName) => drafts.get(keyOf(connection, release));
export const dropDraft = (connection: string | undefined, release: ReleaseName) => { drafts.delete(keyOf(connection, release)); };
