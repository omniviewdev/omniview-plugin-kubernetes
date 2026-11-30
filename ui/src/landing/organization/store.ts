import { pluginData, type PluginData, type PluginDataSnapshot } from '@omniviewdev/runtime/ui/v1';
import { useMemo, useSyncExternalStore } from 'react';

import { admit, documentOf, EMPTY, LIMITS, ORGANIZATION_KEY, UNREADABLE, type Operation } from './schema';

// The organization as the pages read and change it: the host's saved data of this plugin under one key (`pluginData` of the runtime's curated entry, LH2), read as a store in React's sense and written by compare-and-swap. One
// store for the plugin's key serves every page of the window, and the host tells every window when the key changed, so a second window shows a pin with no reload. A host that predates `pluginData` leaves the name out of the entry:
// the hook then answers nothing, and every control of the organization is left out of the pages (a plugin tests for each member that came after the first).

/** What a write says when it did not come to be. */
export const SENTENCES = {
  unread: 'Your saved organization could not be read just now, so it cannot be changed.',
  unsaved: 'The change could not be saved. Try again.',
  busy: 'Your saved organization changed in another window while this was being saved. Try again.',
  large: 'Your saved organization is too large to change.',
} as const;

/** How many times a write that lost a race is made again, on the document that won it: the first try, and four more. */
export const RETRIES = 4;

/**
 * Applies an operation to the organization as the host holds it NOW and writes the result by compare-and-swap on the revision that was read. A write that finds another window got there first (`conflict`) reads again (the store has
 * already, and says so) and applies the operation again to what it read: the document that was read first is never sent twice, so two windows that pin different connections at the same moment end with both pinned. Nothing is
 * written over a document that is not read (a later version, or one that is not what this version writes), and nothing over a revision that is not the one the operation was made on. Answers nothing when it came to be (or there was
 * nothing to change), else the one sentence of why not.
 */
export async function change(store: PluginData, operation: Operation): Promise<string | undefined> {
  for (let retries = 0; ; retries += 1) {
    const { phase, value, revision } = store.getSnapshot();
    if (phase !== 'ready') {
      return SENTENCES.unread;
    }

    const admitted = admit(value);
    if (admitted.kind === 'unreadable') {
      return UNREADABLE[admitted.why];
    }

    const made = operation(admitted.organization);
    if (typeof made === 'string') {
      return made;
    }

    if (made === admitted.organization) {
      return undefined;
    }

    const document = documentOf(made);
    if (new TextEncoder().encode(JSON.stringify(document)).length > LIMITS.bytes) {
      return SENTENCES.large;
    }

    const answer = await store.swap(revision, document);
    if (answer.kind === 'swapped') {
      return undefined;
    }

    if (answer.kind === 'refused') {
      return answer.reason === 'too-large' ? SENTENCES.large : SENTENCES.unsaved;
    }

    if (answer.kind === 'failed') {
      return SENTENCES.unsaved;
    }

    if (retries === RETRIES) {
      return SENTENCES.busy;
    }
  }
}

/** What a page has of the organization. */
export type Organization = {
  /** The pinned connections' keys, in the order they were pinned. None while it is read for the first time, and none when what is stored is not read. */
  readonly pins: readonly string[];
  /** Why the organization cannot be changed, in one sentence: what is stored could not be read, so the page shows none of it. Absent while it can be changed (and while it is read for the first time). */
  readonly sentence: string | undefined;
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
  const sentence = admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : snapshot.phase === 'error' ? SENTENCES.unread : undefined;
  return useMemo(() => (store === undefined ? undefined : { pins, sentence, change: (operation: Operation) => change(store, operation) }), [store, pins, sentence]);
}
