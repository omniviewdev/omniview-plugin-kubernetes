import { pluginData, type PluginData, type PluginDataSnapshot } from '@omniviewdev/runtime/ui/v1';
import { useMemo, useSyncExternalStore } from 'react';

import { admit, documentOf, EMPTY, ORGANIZATION_KEY, refusal, REFUSED, UNREADABLE, type Operation, type OrganizationV1 } from './schema';

// The organization as the pages read and change it, and the one engine that changes any document of the plugin's saved data: the host's saved data of this plugin under one key (`pluginData` of the runtime's curated entry, LH2), read as a
// store in React's sense and written by compare-and-swap. One store for each key serves every page of the window, and the host tells every window when a key changed, so a second window shows a pin with no reload. A host that predates
// `pluginData` leaves the name out of the entry: the hooks then answer nothing, and every control of the organization is left out of the pages (a plugin tests for each member that came after the first). `changeIn` is the ONLY place that writes
// (the rule of `schema.ts`), whatever the key.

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

/** What reading a stored value comes to, for a document of one kind: the document, or the reason it is not read (and so never written over). */
export type Admission<Doc extends object> = { readonly kind: 'ready'; readonly document: Doc } | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/**
 * What the engine needs to know of a document that is kept under one key: how a stored value is read (`admit`, by SHAPE: the rule of `schema.ts`), what is written for a document, which writes its limits refuse (they bind the WRITER) and the
 * sentences that are the document's own: why it is not read, and that the host refused it as too large. The four sentences of `SENTENCES` are worded for the organization: a key whose sentences a page tells words its own when it does.
 */
export type Kind<Doc extends object> = {
  readonly admit: (value: unknown) => Admission<Doc>;
  readonly written: (document: Doc) => unknown;
  readonly refusal: (before: Doc, after: Doc) => string | undefined;
  readonly unreadable: Readonly<Record<'newer' | 'malformed', string>>;
  readonly tooLarge: string;
};

/** The organization, as the engine reads and writes it. */
const organization: Kind<OrganizationV1> = {
  admit: (value) => {
    const admitted = admit(value);
    return admitted.kind === 'ready' ? { kind: 'ready', document: admitted.organization } : admitted;
  },
  written: documentOf,
  refusal,
  unreadable: UNREADABLE,
  tooLarge: REFUSED.bytes,
};

async function attempt<Doc extends object>(store: PluginData, kind: Kind<Doc>, operation: (current: Doc) => Doc | string): Promise<string | undefined> {
  // A store that has not answered its first read, or whose last read failed, is read once more before a change is made on it: that is the way out of both. (After a conflict the store has read the key again already.)
  if (store.getSnapshot().phase !== 'ready') {
    await store.refresh();
  }

  for (let retries = 0; ; retries += 1) {
    const { phase, value, revision } = store.getSnapshot();
    if (phase !== 'ready') {
      return phase === 'loading' ? SENTENCES.reading : SENTENCES.unread;
    }

    const admitted = kind.admit(value);
    if (admitted.kind === 'unreadable') {
      return kind.unreadable[admitted.why];
    }

    const before = admitted.document;
    const after = operation(before);
    if (typeof after === 'string') {
      return after;
    }

    if (after === before) {
      return undefined;
    }

    const refused = kind.refusal(before, after);
    if (refused !== undefined) {
      return refused;
    }

    const answer = await store.swap(revision, kind.written(after));
    if (answer.kind === 'swapped') {
      return undefined;
    }

    if (answer.kind === 'refused') {
      return answer.reason === 'too-large' ? kind.tooLarge : SENTENCES.unsaved;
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
 * Applies an operation to a document as the host holds it NOW and writes the result by compare-and-swap on the revision that was read. The changes of one window are made one after the other, in the order they were asked for: twelve pins
 * started together are twelve writes in that order, and none of them finds the key changed by another of them. A write that finds another WINDOW got there first (`conflict`) reads again (the store has already, and says so) and applies the
 * operation again to what won, at most `RETRIES` more times: the document that was read first is never sent twice, so two windows that pin different connections at the same moment end with both pinned. Nothing is written over a
 * document that is not read (a later version, or one that is not the shape of this version), and no write makes the document pass a limit it did not pass (`refusal`). Answers nothing when it came to be (or there was nothing to
 * change), else the one sentence of why not.
 */
export function changeIn<Doc extends object>(store: PluginData, kind: Kind<Doc>, operation: (current: Doc) => Doc | string): Promise<string | undefined> {
  const turn = (turns.get(store) ?? Promise.resolve()).then(() => attempt(store, kind, operation));
  // The line goes on whatever this change came to.
  turns.set(
    store,
    turn.then(undefined, () => undefined),
  );
  return turn;
}

/** A change of the organization (`changeIn`). */
export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, organization, operation);

export const CHANGED = 'The saved data changed in another window, so nothing was reset. Open Reset again to see it as it is now.';

/** Swaps `empty` over the revision the person was shown, and only over it: what another window saved since is never lost. */
export async function reset(store: PluginData, revision: string, empty: unknown): Promise<string | undefined> {
  const answer = await store.swap(revision, empty);
  return answer.kind === 'swapped' ? undefined : answer.kind === 'conflict' ? CHANGED : SENTENCES.unsaved;
}

/** What a page has of the organization. */
export type Organization = {
  /** The pinned connections' keys, in the order they were pinned. None while it is read for the first time, and none when what is stored is not read. */
  readonly pins: readonly string[];
  /** Whether the person collapsed the Connections card of the home page. */
  readonly collapsed: boolean;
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

/** The host's store for one key of this plugin's saved data, or nothing where the host has no `pluginData` (a plugin tests for each member that came after the first). */
export const storeOf = (plugin: string, key: string): PluginData | undefined => (typeof pluginData === 'function' ? pluginData({ pluginID: plugin, key }) : undefined);

/** One key of this plugin's saved data as a hook reads it: the host's store for it and what it holds now. No store where the host has no `pluginData`, or where the caller is not `enabled` (a page that does not read the key subscribes to nothing). */
export function useStored(plugin: string, key: string, enabled = true): { readonly store: PluginData | undefined; readonly snapshot: PluginDataSnapshot } {
  const store = enabled ? storeOf(plugin, key) : undefined;
  const snapshot = useSyncExternalStore(store?.subscribe ?? quiet, store?.getSnapshot ?? unread);
  return { store, snapshot };
}

/** Whether the host has answered the first read of every one of these keys, with a value or with the news that it could not read it: a page that draws by the keys waits for it, so that it never draws what a key has not yet decided. True where the host keeps no saved data (nothing to wait for). */
export function useAnswered(plugin: string, keys: readonly string[]): boolean {
  const stores = useMemo(() => keys.flatMap((key) => storeOf(plugin, key) ?? []), [plugin, keys]);
  const subscribe = useMemo(() => (notify: () => void) => {
    const stops = stores.map((store) => store.subscribe(notify));
    return () => { for (const stop of stops) { stop(); } };
  }, [stores]);
  return useSyncExternalStore(subscribe, () => stores.every((store) => store.getSnapshot().phase !== 'loading'));
}

/** The organization of this plugin's connections, or nothing where the host has no `pluginData` (or the caller is not `enabled`): then the pages draw no control of it. */
export function useOrganization(plugin: string, enabled = true): Organization | undefined {
  const { store, snapshot } = useStored(plugin, ORGANIZATION_KEY, enabled);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  const pins = admitted.kind === 'ready' ? admitted.organization.pins : EMPTY.pins;
  const collapsed = admitted.kind === 'ready' && admitted.organization.collapsed;
  const locked = admitted.kind === 'unreadable';
  const sentence = admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : snapshot.phase === 'error' ? SENTENCES.unread : undefined;
  return useMemo(() => (store === undefined ? undefined : { pins, collapsed, sentence, locked, change: (operation: Operation) => change(store, operation) }), [store, pins, collapsed, sentence, locked]);
}
