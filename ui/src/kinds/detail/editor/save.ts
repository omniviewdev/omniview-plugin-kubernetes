import type { IconName } from '@omniviewdev/kit';
import * as host from '@omniviewdev/runtime/ui/v2';
import type { ActionOutcome, HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { DraftStore } from './draft';
import { equal, readDraftSource, type SourceIdentity } from './source';

// The Editor's one write: the host's apply, asked through `runAction` on the record the page shows. The host builds the change list from that record and this
// document, asks the person every time and writes only what they approve; it refuses a record that is not on screen, an edit of what the server owns and a
// partial read. The page sends the document as it was typed and says what came of it. Nothing of the object is logged.

export const APPLY_ACTION = 'omniview/resource.apply.v1';

export type SaveState =
  | { readonly kind: 'pending' | 'saved' }
  /** Nothing is known to be saved, for this reason. The draft is kept. */
  | { readonly kind: 'kept'; readonly icon: IconName; readonly label: string; readonly detail: string };

const kept = (label: string, detail: string, icon: IconName = 'status-error'): SaveState => ({ kind: 'kept', icon, label, detail });

function keptBy(outcome: Exclude<ActionOutcome, { readonly status: 'ok' }>, kind: string): SaveState {
  switch (outcome.status) {
    case 'denied':
      return kept('Not approved', 'Nothing was saved. Your draft is kept.', 'status-warning');
    case 'cancelled':
      return kept('Save cancelled', 'Your draft is kept.', 'status-info');
    case 'error':
      return outcome.code === 'CONFLICT'
        ? kept(`${kind} changed`, `The ${kind} changed since it was read. Your draft is kept.`, 'status-warning')
        // The host's public sentence: it names what it refused, such as a field the server owns.
        : kept('Save failed', `${outcome.message || 'Not saved.'} Your draft is kept.`);
  }
}

/** Sends the draft of `record`, the record on screen, once: a second call while the host has not answered does nothing. Only `ok` drops the draft. */
export async function saveDraft(pluginID: string, store: DraftStore, record: HostRecord, identity: SourceIdentity): Promise<void> {
  const draft = store.read();
  const revision = record.record.sourceRevision;
  if (draft === undefined || revision === undefined || store.readSave()?.kind === 'pending') return;
  const read = readDraftSource(draft.text, draft.baseline, identity);
  if (read.kind === 'invalid') {
    store.writeSave(kept('Not saved', read.message));
    return;
  }
  if (equal(read.input, read.saved)) {
    store.writeSave(kept(`No ${identity.kind} fields changed`, 'Nothing was sent. Only comments or formatting changed.', 'status-info'));
    return;
  }
  // A host that predates the run lane has an entry without the name. It is read from the namespace, so that such a runtime still loads.
  if (typeof host.runAction !== 'function') {
    store.writeSave(kept('Saving needs a newer Omniview', 'Nothing was sent. Your draft is kept.', 'status-warning'));
    return;
  }

  store.writeSave({ kind: 'pending' });
  let outcome: ActionOutcome;
  try {
    // The host admits plain data with exactly these members (`pageApplyGate.ts`).
    outcome = await host.runAction({
      pluginID,
      request: {
        route: { connection: record.route.connection },
        action: APPLY_ACTION,
        reference: record.record.reference,
        input: { kind: 'map', value: { object: read.input, expectedRevision: { kind: 'string', value: revision } } },
      },
    });
  } catch {
    // `runAction` answers an outcome for a failed call; a rejection must still release the draft.
    store.writeSave(kept('Save failed', 'Not saved. Your draft is kept.'));
    return;
  }
  if (outcome.status !== 'ok') {
    store.writeSave(keptBy(outcome, identity.kind));
    return;
  }
  store.writeSave({ kind: 'saved' });
  store.write(undefined);
}
