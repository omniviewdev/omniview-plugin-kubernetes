import * as host from '@omniviewdev/runtime/ui/v2';
import { callAction, ErrorTypes, jsonToValue, parseAppError, valueToJSON, type AccessRoute, type ActionOutcome, type ResourceReference } from '@omniviewdev/runtime/ui/v2';

import { isObject } from '../object';
import { lacksPermission, MAY_BE_SAVED, NOT_CONFIRMED, NOT_PERMITTED, saysNothingWritten } from '../saveOutcome';

import { base64Of } from './bytes';
import { bytesOfContent, textOfContent, type Content } from './content';
import { changesOf, encodingOf, markConflicts, markSent, sinceSent, type Change, type Draft } from './draft';
import type { ObjectData } from './entries';
import type { DraftStore } from './store';

// What the page asks of the plugin's backend to change the data of an object, and what it hears back. The new UI's runtime entry has no write of the SDK's `update` operation, so a save is the plugin's own action,
// `kubernetes.data-update.v1` (`pkg/plugin/resource/editor_data_update.go`), which reads the object itself and changes the keys it is told to, each against the value the person saw of it. The save is a write, so it runs through the host's
// `runAction`, which asks the person when the action needs it and records the write, and answers one of four outcomes; the check of access is a read and stays on `callAction`. A refusal is said in the words of its class, never in the words the
// cluster sent.

export const DATA_UPDATE_ACTION = 'kubernetes.data-update.v1';
export const DATA_ACCESS_ACTION = 'kubernetes.data-access.v1';

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

const written = (content: Content): { readonly encoding: 'text' | 'base64'; readonly value: string } => {
  const text = textOfContent(content);
  return text === undefined ? { encoding: 'base64', value: base64Of(bytesOfContent(content)) } : { encoding: 'text', value: text };
};

/** What one change says to the action: the key, what to do, the value written as text or base64 and what the person saw of the key. */
function changeJson(change: Change): Json {
  const item: Record<string, Json> = { op: change.op, key: change.key };
  if (change.op === 'set') {
    const encoding = encodingOf(change);
    item.encoding = encoding;
    item.value = encoding === 'text' ? (textOfContent(change.value) ?? '') : base64Of(bytesOfContent(change.value));
  }

  if (change.base !== undefined) {
    item.base = change.base === 'absent' ? { absent: true } : written(change.base);
  }

  if (change.force) {
    item.force = true;
  }

  return item;
}

/** The input of `kubernetes.data-update.v1` for a draft's changes, made against a version. */
export const saveInput = (version: string, changes: readonly Change[]): Json => ({ resourceVersion: version, changes: changes.map(changeJson) });

export type SaveResult =
  | { readonly status: 'saved'; readonly version: string }
  | { readonly status: 'conflict'; readonly version: string; readonly keys: readonly string[] }
  /** The save did not happen, or whether it did is not known (`unconfirmed`), for this reason. The draft is kept. */
  | { readonly status: 'failed'; readonly failure: Failure };

/** The answer of the action as a result, or undefined for an answer that is not the one the action declares. */
export function resultOf(answer: unknown): SaveResult | undefined {
  if (!isObject(answer) || typeof answer.resourceVersion !== 'string') {
    return undefined;
  }

  if (answer.status === 'saved') {
    return { status: 'saved', version: answer.resourceVersion };
  }

  return undefined;
}

/**
 * The keys that a save found changed in the cluster, or undefined for an error that is not that conflict. The action names each by the place of its change in the input, with the version that holds the other values (`dataConflict` in
 * `editor_data_update.go`). A conflict of another cause (an object that was replaced) names none.
 */
function conflictOf({ code, fields }: Extract<ActionOutcome, { readonly status: 'error' }>, changes: readonly Change[]): SaveResult | undefined {
  const version = fields?.['/resourceVersion'];
  if (code !== 'CONFLICT' || version === undefined) {
    return undefined;
  }

  return { status: 'conflict', version, keys: changes.filter((_, index) => fields?.[`/changes/${String(index)}`] !== undefined).map(({ key }) => key) };
}

/** Why a save or a read of access did not happen, in the words of its class. */
export type Failure =
  | { readonly kind: 'forbidden'; readonly message: string }
  | { readonly kind: 'immutable'; readonly message: string }
  | { readonly kind: 'replaced'; readonly message: string }
  | { readonly kind: 'moved'; readonly message: string }
  | { readonly kind: 'limit'; readonly message: string }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'gone'; readonly message: string }
  | { readonly kind: 'declined'; readonly message: string }
  | { readonly kind: 'unconfirmed'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string };

/** The write may have been made: the answer does not say. */
const UNCONFIRMED: Failure = { kind: 'unconfirmed', message: `${NOT_CONFIRMED}. ${MAY_BE_SAVED}` };

/** What a rejection of the host's call says: the class the host gave it, in this page's words. */
export function failureOf(error: unknown): Failure {
  const { type, code, status } = parseAppError(error);
  if (type === ErrorTypes.CANCELLED) {
    return UNCONFIRMED;
  }

  return failureOfClass(code, status);
}

/**
 * What an `error` outcome of `runAction` says: its class in this page's words, and for a class the page has no words for the host's own public sentence, as it gave it. `RESOURCE_LIMIT` is one of those: the host gives it for its own quota of runs and
 * prompts as well as for a payload that is too big, and the page measures the payload itself before it sends (`problemsOf`: "Over 1 MiB"), so a limit that comes back is said in the host's sentence and never as a size.
 */
function failureOfOutcome(outcome: Extract<ActionOutcome, { readonly status: 'error' }>): Failure {
  if (!saysNothingWritten(outcome)) {
    return UNCONFIRMED;
  }

  const { code, message } = outcome;
  const sentence = message === '' ? 'Not saved' : message;
  if (code === 'RESOURCE_LIMIT') {
    return { kind: 'limit', message: sentence };
  }

  const failure = failureOfClass(code, undefined);
  return failure.kind === 'unavailable' ? { kind: 'unavailable', message: sentence } : failure;
}

function failureOfClass(code: string | undefined, status: number | undefined): Failure {
  switch (code) {
    case 'DECLINED':
      return { kind: 'declined', message: 'Not approved' };
    case 'FORBIDDEN':
      return { kind: 'forbidden', message: NOT_PERMITTED };
    case 'UNSUPPORTED':
      return { kind: 'immutable', message: 'This cannot be changed' };
    case 'NOT_FOUND':
      return { kind: 'gone', message: 'It no longer exists' };
    case 'CONFLICT':
      return { kind: 'replaced', message: 'It changed while saving' };
    case 'RESOURCE_LIMIT':
      return { kind: 'limit', message: 'Over 1 MiB' };
    case 'INVALID_REQUEST':
      return { kind: 'invalid', message: 'The cluster refused it' };
    default:
      if (status === 403) {
        return { kind: 'forbidden', message: NOT_PERMITTED };
      }

      return code !== undefined && saysNothingWritten({ status: 'error', code, message: '' }) ? { kind: 'unavailable', message: 'Not saved' } : UNCONFIRMED;
  }
}

/**
 * Sends the draft once and keeps what came of it in the store, above the tab. It is tied to nothing on screen: a tab that is left ends no save, and the person who comes back reads how it stands. A second call while one
 * is out does nothing. Answers whether the draft was written.
 */
export async function saveData(store: DraftStore, update: DataActions['update'], draft: Draft, data: ObjectData): Promise<boolean> {
  if (store.readSave()?.kind === 'saving') {
    return false;
  }

  store.writeSave({ kind: 'saving' });
  let result: SaveResult;
  try {
    result = await update(draft.version, changesOf(draft, data));
  } catch (error) {
    result = { status: 'failed', failure: failureOf(error) };
  }

  // A draft that was retired while the save was out (access lost, object gone) is not brought back, and one begun for another object is not touched.
  const now = store.read();
  const held = now?.incarnation === draft.incarnation ? now : undefined;
  if (result.status === 'saved') {
    if (held !== undefined) {
      store.write(sinceSent(held, draft));
    }

    store.writeSave({ kind: 'saved' });
    return true;
  }

  if (result.status === 'failed') {
    // Not approved, refused, failed or unknown: the draft is kept, and nothing here asks again. A save over a write that did land is refused by the cluster.
    if (held !== undefined && result.failure.kind === 'unconfirmed') {
      store.write(markSent(held, draft));
    }

    store.writeSave({ kind: 'failed', failure: result.failure });
    return false;
  }

  if (held === undefined) {
    store.writeSave(undefined);
    return false;
  }

  // The keys that are marked are counted, not those that the error names: it names a bounded number, and a renamed key by both its names.
  const marked = markConflicts(held, result.keys, result.version);
  store.write(marked);
  store.writeSave({ kind: 'conflict', keys: [...marked.items.values()].filter(({ conflict }) => conflict).length });
  return false;
}

/** What a page asks of the backend for one object: the host's one-shot call, which keeps nothing of the answer. */
export type DataActions = {
  /** Runs the save through the host: it answers what came of it, and rejects only for an answer that is not the one the action declares. */
  readonly update: (version: string, changes: readonly Change[], signal?: AbortSignal) => Promise<SaveResult>;
  /** Whether the cluster lets the person update the object. */
  readonly access: (signal?: AbortSignal) => Promise<boolean>;
};

export function dataActions(pluginID: string, route: AccessRoute, reference: ResourceReference): DataActions {
  const run = async (action: string, input: Json, signal: AbortSignal | undefined): Promise<unknown> =>
    valueToJSON(await callAction({ pluginID, ...(signal === undefined ? {} : { signal }), request: { route, reference, action, input: jsonToValue(input) } }));
  return {
    update: async (version, changes, signal) => {
      // A host older than the one that serves `runAction` has no way to run a write that the person approves: the page says so, and sends nothing. It is read from the namespace, so that a runtime without the name still loads.
      if (typeof host.runAction !== 'function') {
        return { status: 'failed', failure: { kind: 'unavailable', message: 'Saving needs a newer Omniview' } };
      }

      const outcome = await host.runAction({ pluginID, ...(signal === undefined ? {} : { signal }), request: { route, reference, action: DATA_UPDATE_ACTION, input: jsonToValue(saveInput(version, changes)) } });
      switch (outcome.status) {
        case 'denied':
          // Permission was refused, or the person did not approve it, or declined a moment ago: the same call answers so for a short time, and nothing here asks again.
          return { status: 'failed', failure: lacksPermission(outcome) ? { kind: 'forbidden', message: NOT_PERMITTED } : { kind: 'declined', message: 'Not approved' } };
        case 'cancelled':
          return { status: 'failed', failure: UNCONFIRMED };
        case 'error':
          return conflictOf(outcome, changes) ?? { status: 'failed', failure: failureOfOutcome(outcome) };
        case 'ok': {
          const result = resultOf(valueToJSON(outcome.value));
          if (result === undefined) {
            throw new TypeError('The answer is not the one the action declares.');
          }

          return result;
        }
      }
    },
    access: async (signal) => {
      const answer = await run(DATA_ACCESS_ACTION, {}, signal);
      if (!isObject(answer) || typeof answer.update !== 'boolean') {
        throw new TypeError('The answer is not the one the action declares.');
      }

      return answer.update;
    },
  };
}
