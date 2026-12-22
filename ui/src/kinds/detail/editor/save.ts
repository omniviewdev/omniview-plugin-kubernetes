import type { IconName } from '@omniviewdev/kit';
import * as host from '@omniviewdev/runtime/ui/v2';
import type { ActionOutcome, ExtensionRootV1, HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { DraftStore } from './draft';
import { planDraft, type DraftPlan } from './rebase';
import { printSource, type SourceIdentity } from './source';

// The Editor's one write: the host's apply, asked through `runAction` on the record the page shows. The host builds the change list from that record and this
// document, asks the person every time and writes only what they approve; it refuses a record that is not on screen, an edit of what the server owns and a
// partial read. The page sends the person's changes on the latest object and says what came of it. Nothing of the object is logged.

export const APPLY_ACTION = 'omniview/resource.apply.v1';

/** What the last Save came to, for the object of one `uid`: an object made again under the same name has none of it. */
export type SaveState = { readonly uid: string | undefined } & (
  | { readonly kind: 'pending'; readonly cancel: () => void }
  /** Written. Until an object newer than `revision` arrives, `text` is what was sent; with no revision there is nothing to wait for. */
  | { readonly kind: 'saved'; readonly revision: string | undefined; readonly text: string }
  /** Nothing is known to be saved, for this reason. The draft is kept. */
  | { readonly kind: 'kept'; readonly icon: IconName; readonly label: string; readonly detail: string }
);

const kept = (uid: string | undefined, label: string, detail: string, icon: IconName = 'status-warning'): SaveState => ({ kind: 'kept', uid, icon, label, detail });

/** For every end of a sent call that does not say what the cluster holds. */
const unconfirmed = (uid: string | undefined) => kept(uid, 'Save not confirmed', 'The change may have been saved. Check the live object before saving again.');

/** `outcome` is whatever the host answered, `undefined` for a call that was rejected. Only what says that nothing was written is read as such. */
function keptBy(outcome: Exclude<ActionOutcome, { readonly status: 'ok' }> | null | undefined, uid: string | undefined, kind: string): SaveState {
  switch (outcome?.status) {
    case 'denied':
      return kept(uid, 'Not approved', 'Nothing was saved. The change was declined, or Omniview or the cluster did not allow it. After a decline, wait 30 seconds before saving again.');
    case 'cancelled':
      return kept(uid, 'Save cancelled', 'The change may have been saved. Check the live object before saving again.');
    case 'error':
      // `message` is the host's public sentence: it names what it refused, such as a field the server owns.
      switch (outcome.code) {
        case 'CONFLICT':
          return kept(uid, `${kind} changed`, `The ${kind} changed since it was read. Your draft is kept.`);
        case 'UNSUPPORTED':
          return kept(uid, 'Saving is not available here', `${outcome.message || 'The host gave no reason.'} Your draft is kept.`, 'status-info');
        case 'INVALID_REQUEST': case 'FORBIDDEN': case 'UNAUTHORIZED': case 'NOT_FOUND': case 'RESOURCE_LIMIT':
          return kept(uid, 'Save failed', `${outcome.message || 'Not saved.'} Your draft is kept.`, 'status-error');
        default:
          return unconfirmed(uid);
      }
    default:
      return unconfirmed(uid);
  }
}

/** How many of the edited fields a refusal names. */
const NAMED_PATHS = 5;

function blockedBy(plan: Exclude<DraftPlan, { readonly kind: 'ready' }>, uid: string | undefined, kind: string): SaveState {
  switch (plan.kind) {
    case 'invalid':
      return kept(uid, 'Not saved', plan.message, 'status-error');
    case 'unchanged':
      return kept(uid, `No ${kind} fields changed`, 'Nothing was sent. Only comments or formatting changed.', 'status-info');
    case 'conflict': {
      const more = plan.paths.length - NAMED_PATHS;
      const named = `${plan.paths.slice(0, NAMED_PATHS).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
      return kept(uid, 'Changed underneath', `The live ${kind} changed fields you edited: ${named}. Nothing was sent. Your draft is kept.`);
    }
  }
}

/**
 * Sends the draft over `record`, the record on screen, once: a second call while the host has not answered does nothing. The draft, the object's identity, the
 * revision and the reference are all read here, from these two. `drawn` is the record's witness when it was drawn. Only `ok` drops the draft.
 */
export async function saveDraft(pluginID: string, store: DraftStore, record: HostRecord, drawn: ExtensionRootV1 | undefined, identity: SourceIdentity): Promise<void> {
  const draft = store.read();
  if (draft === undefined || store.readSave()?.kind === 'pending') return;
  const { reference } = record.record;
  const uid = reference.incarnation;
  // The source takes a record's witness back before React draws what follows it.
  if (drawn !== undefined && host.extensionRootOf(record) === undefined) {
    store.writeSave(kept(uid, 'Not saved', `The live ${identity.kind} changed. Nothing was sent.`));
    return;
  }
  const plan = planDraft(draft, record.record, identity);
  if (plan.kind !== 'ready') {
    store.writeSave(blockedBy(plan, uid, identity.kind));
    return;
  }
  // A host that predates the run lane has an entry without the name. It is read from the namespace, so that such a runtime still loads.
  if (typeof host.runAction !== 'function') {
    store.writeSave(kept(uid, 'Saving needs a newer Omniview', 'Nothing was sent. Your draft is kept.'));
    return;
  }

  const sent = plan.revision === draft.baseline.sourceRevision ? draft.text : printSource(plan.object);
  const controller = new AbortController();
  // Said at once: a call that is stopped may never be answered.
  controller.signal.addEventListener('abort', () => { store.writeSave(unconfirmed(uid)); }, { once: true });
  store.writeSave({ kind: 'pending', uid, cancel: () => { controller.abort(); } });
  let outcome: ActionOutcome | null | undefined;
  try {
    // The host admits plain data with exactly these members (`pageApplyGate.ts`).
    outcome = await host.runAction({
      pluginID,
      signal: controller.signal,
      request: {
        route: { connection: record.route.connection },
        action: APPLY_ACTION,
        reference,
        input: { kind: 'map', value: { object: plan.object, expectedRevision: { kind: 'string', value: plan.revision } } },
      },
    });
  } catch {
    outcome = undefined;
  }
  if (controller.signal.aborted) return;
  if (outcome?.status !== 'ok') {
    store.writeSave(keptBy(outcome, uid, identity.kind));
    return;
  }
  store.writeSave({ kind: 'saved', uid, revision: plan.noop ? undefined : plan.revision, text: sent });
  store.write(undefined);
  store.renew();
}

/** Moves the draft onto `record`, the record on screen, without sending it. A draft that cannot be moved stays, and the reason is said. */
export function rebaseDraft(store: DraftStore, record: HostRecord, identity: SourceIdentity): void {
  const draft = store.read();
  if (draft === undefined || store.readSave()?.kind === 'pending') return;
  const plan = planDraft(draft, record.record, identity);
  if (plan.kind !== 'ready') {
    store.writeSave(blockedBy(plan, record.record.reference.incarnation, identity.kind));
    return;
  }
  const original = printSource(plan.latest);
  const text = printSource(plan.object);
  store.writeSave(undefined);
  store.write(original === text ? undefined : { baseline: record.record, original, text });
  store.renew();
}
