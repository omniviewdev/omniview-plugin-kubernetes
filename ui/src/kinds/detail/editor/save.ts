import type { IconName } from '@omniviewdev/kit';
import * as host from '@omniviewdev/runtime/ui/v2';
import type { ActionOutcome, ExtensionRootV1, HostRecord } from '@omniviewdev/runtime/ui/v2';

import { lacksPermission, MAY_BE_SAVED, NOT_CONFIRMED, NOT_PERMITTED, saysNothingWritten } from '../../saveOutcome';

import type { DraftStore } from './draft';
import { planDraft, type Conflict, type DraftPlan } from './rebase';
import type { SourceIdentity } from './source';

// The Editor's one write: the host's apply, asked through `runAction` on the record the page shows. The host builds the change list from that record and this
// document, asks the person every time and writes only what they approve; it refuses a record that is not on screen, an edit of what the server owns and a
// partial read. The page sends the person's changes on the latest object and says what came of it. Nothing of the object is logged.

export const APPLY_ACTION = 'omniview/resource.apply.v1';

/** What the last Save came to, for the object of one `uid`: an object made again under the same name has none of it. */
export type SaveState = { readonly uid: string | undefined } & (
  | { readonly kind: 'pending'; readonly cancel: () => void }
  /** Written. Until an object newer than `revision` arrives, `text`, the draft as typed, stays; with no revision there is nothing to wait for. */
  | { readonly kind: 'saved'; readonly revision: string | undefined; readonly text: string }
  /** Nothing is known to be saved, for this reason. The draft is kept. */
  | {
    readonly kind: 'kept';
    readonly icon: IconName;
    readonly label: string;
    readonly detail: string;
    /** The reason in one short line, where `detail` says more than that. */
    readonly brief?: string;
    /** The fields named as changed underneath, each of which the person may keep their value of. */
    readonly conflicts?: readonly Conflict[];
    /** The live object holds the draft's changes: the person may drop the draft and read it. */
    readonly offersStored?: true;
    /** The line is the reason alone: its mark says what became of the save. */
    readonly bare?: true;
    /** Refused because the object changed: the person may compare, or save theirs over it. */
    readonly moved?: true;
  }
);

const kept = (uid: string | undefined, label: string, detail: string, icon: IconName = 'status-warning', brief?: string) => ({ kind: 'kept' as const, uid, icon, label, detail, brief });

/** For every end of a sent call that does not say what the cluster holds. */
const MAYBE_SAVED = `${MAY_BE_SAVED} Check the object.`;
const unconfirmed = (uid: string | undefined) => kept(uid, NOT_CONFIRMED, 'The change may have been saved. Check the live object before saving again.', 'status-warning', MAYBE_SAVED);

/** `outcome` is whatever the host answered, `undefined` for a call that was rejected. Only what says that nothing was written is read as such. */
function keptBy(outcome: Exclude<ActionOutcome, { readonly status: 'ok' }> | null | undefined, uid: string | undefined, kind: string): SaveState {
  switch (outcome?.status) {
    case 'denied':
      // The host marks a question it took back itself: nobody declined it, so no wait follows.
      if ('withdrawn' in outcome && outcome.withdrawn === true) {
        return kept(uid, 'Not saved', 'The page changed before the change was sent, so nothing was saved. Your draft is kept.', 'status-warning', 'The page changed first. Nothing was saved.');
      }
      if (lacksPermission(outcome)) {
        return { ...kept(uid, 'Save failed', NOT_PERMITTED, 'status-error'), bare: true };
      }
      return kept(uid, 'Not approved', 'Nothing was saved. The change was declined, or Omniview or the cluster did not allow it. After a decline, wait 30 seconds before saving again.', 'status-warning', 'Declined or not allowed. Nothing was saved.');
    case 'cancelled':
      return kept(uid, 'Save cancelled', 'The change may have been saved. Check the live object before saving again.', 'status-warning', MAYBE_SAVED);
    case 'error':
      if (!saysNothingWritten(outcome.code)) {
        return unconfirmed(uid);
      }
      // `message` is the host's public sentence: it names what it refused, such as a field the server owns.
      switch (outcome.code) {
        case 'CONFLICT':
          return { ...kept(uid, `${kind} changed`, 'Changed by someone else. Not saved.'), bare: true, moved: true };
        case 'UNSUPPORTED':
          return kept(uid, 'Saving is not available here', `${outcome.message || 'The host gave no reason.'} Your draft is kept.`, 'status-info', outcome.message || 'The host gave no reason.');
        default:
          return { ...kept(uid, 'Save failed', outcome.message || 'Not saved.', 'status-error'), bare: true };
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
    case 'present':
      return { ...kept(uid, 'The live object already has your changes', 'Nothing was sent.', 'status-info'), offersStored: true };
    case 'conflict': {
      const conflicts = plan.conflicts.slice(0, NAMED_PATHS);
      const more = plan.conflicts.length - conflicts.length;
      const named = `${conflicts.map(({ pointer }) => pointer).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
      return {
        ...kept(uid, 'Changed underneath', `The live ${kind} changed fields you edited: ${named}. Nothing was sent. Open Changes, then Keep my value for a field, or undo your edit of it.`, 'status-warning', named),
        conflicts,
      };
    }
  }
}

/** The person keeps their value of one named field over the live one they were shown. Nothing is sent, and the typed text stays. */
export function keepMine(store: DraftStore, conflict: Conflict): void {
  const draft = store.read();
  const save = store.readSave();
  if (draft === undefined || save?.kind !== 'kept' || save.conflicts === undefined) return;
  store.write({ ...draft, accepted: new Map(draft.accepted).set(conflict.pointer, conflict.seen) });
  const conflicts = save.conflicts.filter((other) => other !== conflict);
  store.writeSave(conflicts.length > 0 ? { ...save, conflicts } : kept(save.uid, 'Keeping your value', 'Press Save to send it.', 'status-info'));
}

/** Drops a draft whose changes `record`, the record on screen, already holds. It is read again here: a record that moved on since keeps the draft. */
export function showStored(store: DraftStore, record: HostRecord, identity: SourceIdentity): void {
  const draft = store.read();
  if (draft === undefined) return;
  const plan = planDraft(draft, record.record, identity);
  if (plan.kind !== 'present') {
    store.writeSave(plan.kind === 'ready' ? undefined : blockedBy(plan, record.record.reference.incarnation, identity.kind));
    return;
  }
  store.writeSave(undefined);
  store.write(undefined);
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
  store.writeSave({ kind: 'saved', uid, revision: plan.noop ? undefined : plan.revision, text: draft.text });
  store.write(undefined);
}
