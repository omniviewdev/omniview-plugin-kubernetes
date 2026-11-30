import { pluginData, type PluginData, type PluginDataSnapshot } from '@omniviewdev/runtime/ui/v1';
import { useMemo, useSyncExternalStore } from 'react';

import { admit, documentOf, EMPTY, ORGANIZATION_KEY, refusal, REFUSED, UNREADABLE, type Operation } from './schema';

// The organization as the pages read and change it: the host's saved data of this plugin under one key (`pluginData` of the runtime's curated entry, LH2), read as a store in React's sense and written by compare-and-swap. One
// store for the plugin's key serves every page of the window, and the host tells every window when the key changed, so a second window shows a pin with no reload. A host that predates `pluginData` leaves the name out of the entry:
// the hook then answers nothing, and every control of the organization is left out of the pages (a plugin tests for each member that came after the first). `change` is the ONLY place that writes (the rule of `schema.ts`).

/** What a change says when it did not come to be, besides what the document's own rules say (`schema.ts`). */
export const SENTENCES = {
  unread: 'Your saved organization could not be read just now.',
  reading: 'Your saved organization is still being read. Try again in a moment.',
  unsaved: 'The change could not be saved. Try again.',
  busy: 'Your saved organization changed in another window while this was being saved. Try again.',
} as const;

/** How many times a write that lost a race to another window is made again, on the document that won it: the first try, and four more. */
export const RETRIES = 4;

/** The line of changes of each store: the changes of a window are made one after the other, in the order they were asked for. */
const turns = new WeakMap<PluginData, Promise<unknown>>();

async function attempt(store: PluginData, operation: Operation): Promise<string | undefined> {
  // A store that has not answered its first read, or whose last read failed, is read once more before a change is made on it: that is the way out of both. (After a conflict the store has read the key again already.)
  if (store.getSnapshot().phase !== 'ready') {
    await store.refresh();
  }

  for (let retries = 0; ; retries += 1) {
    const { phase, value, revision } = store.getSnapshot();
    if (phase !== 'ready') {
      return phase === 'loading' ? SENTENCES.reading : SENTENCES.unread;
    }

    const admitted = admit(value);
    if (admitted.kind === 'unreadable') {
      return UNREADABLE[admitted.why];
    }

    const before = admitted.organization;
    const after = operation(before);
    if (typeof after === 'string') {
      return after;
    }

    if (after === before) {
      return undefined;
    }

    const refused = refusal(before, after);
    if (refused !== undefined) {
      return refused;
    }

    const answer = await store.swap(revision, documentOf(after));
    if (answer.kind === 'swapped') {
      return undefined;
    }

    if (answer.kind === 'refused') {
      return answer.reason === 'too-large' ? REFUSED.bytes : SENTENCES.unsaved;
    }

    if (answer.kind === 'failed') {
      return SENTENCES.unsaved;
    }

    if (retries === RETRIES) {
      return SENTENCES.busy;
    }
  }
}

/**
 * Applies an operation to the organization as the host holds it NOW and writes the result by compare-and-swap on the revision that was read. The changes of one window are made one after the other, in the order they were asked for: twelve pins
 * started together are twelve writes in that order, and none of them finds the key changed by another of them. A write that finds another WINDOW got there first (`conflict`) reads again (the store has already, and says so) and applies the
 * operation again to what won, at most `RETRIES` more times: the document that was read first is never sent twice, so two windows that pin different connections at the same moment end with both pinned. Nothing is written over a
 * document that is not read (a later version, or one that is not the shape of this version), and no write makes the document pass a limit it did not pass (`refusal`). Answers nothing when it came to be (or there was nothing to
 * change), else the one sentence of why not.
 */
export function change(store: PluginData, operation: Operation): Promise<string | undefined> {
  const turn = (turns.get(store) ?? Promise.resolve()).then(() => attempt(store, operation));
  // The line goes on whatever this change came to.
  turns.set(
    store,
    turn.then(undefined, () => undefined),
  );
  return turn;
}

/** What a page has of the organization. */
export type Organization = {
  /** The pinned connections' keys, in the order they were pinned. None while it is read for the first time, and none when what is stored is not read. */
  readonly pins: readonly string[];
  /** The one sentence a page tells of the organization, in a notice: what is stored could not be read (a later version, or not the shape of this version), or the host could not read the key at the last try. Absent while there is nothing to say, which includes the first read. */
  readonly sentence: string | undefined;
  /** What is stored is not shown and cannot be changed (a later version, or not the shape of this version): the item that pins is unavailable. Not so while the host could not read the key: a change reads it again first. */
  readonly locked: boolean;
  /** Applies an operation to what the host holds and saves it: answers the sentence of why not, or nothing when it came to be. */
  readonly change: (operation: Operation) => Promise<string | undefined>;
};

/** What a hook reads where the host has no store: a first read that never answers, and nothing to listen to. */
const UNREAD: PluginDataSnapshot = { phase: 'loading', value: undefined, revision: '' };
const unread = (): PluginDataSnapshot => UNREAD;
const quiet = (): (() => void) => () => undefined;

/** The organization of this plugin's connections, or nothing where the host has no `pluginData`: then the pages draw no control of it. */
export function useOrganization(plugin: string): Organization | undefined {
  const store = typeof pluginData === 'function' ? pluginData({ pluginID: plugin, key: ORGANIZATION_KEY }) : undefined;
  const snapshot = useSyncExternalStore(store?.subscribe ?? quiet, store?.getSnapshot ?? unread);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  const pins = admitted.kind === 'ready' ? admitted.organization.pins : EMPTY.pins;
  const locked = admitted.kind === 'unreadable';
  const sentence = admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : snapshot.phase === 'error' ? SENTENCES.unread : undefined;
  return useMemo(() => (store === undefined ? undefined : { pins, sentence, locked, change: (operation: Operation) => change(store, operation) }), [store, pins, sentence, locked]);
}
