import type { DataColor } from '@omniviewdev/kit';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { isObject } from '../../kinds/object';

import { bytesOf, LIMITS, readRecordDocument } from './schema';
import { changeIn, SENTENCES, useStored, type Admission, type Kind } from './store';

// What the person says of each of their connections that a kubeconfig cannot: tags, a note and the color of its avatar. ONE JSON document under its own key, `identities.v1` (with 1,024 connections and modest tags and notes it measures 286 to 514 KiB, which
// `organization.v1` does not hold: `schema.ts`). It keeps the rule of `schema.ts`: reading is SHAPE (`readRecordDocument`: a later version or a document that is not the shape of this version is never interpreted and never written over; what it does not know is
// carried at every depth) and writing is LIMITS, which bind the writer; it is written through the same engine as every key (`store.ts`, `changeIn`). It is the person's own free text and nothing of it is given to another plugin: the facts of the connection menu are
// built from the host's connection alone, and a test holds them to their five keys for a connection that has tags and a note.
//
//   { "version": 1, "entries": { "<the connection's key>": { "tags": ["prod", "team-payments"], "note": "…", "color": "purple" }, … } }
//
// An entry is read by SHAPE too: an object whose `tags` (when it has one) is a list, and whose `note` and `color` (when it has them) are text. One that is not is carried as it was, read as nothing and never written over. Inside an entry a tag that is no text with something
// in it is kept where it is and is no tag; a color that is not one of this build's is no color (a later build may have more) and is kept; every other member is carried (the environment, to come). An entry with nothing left is taken out of the document.

/** The key of the plugin's saved data that holds the document. */
export const IDENTITIES_KEY = 'identities.v1';

const VERSION = 1;

/** The colors a person may give a connection's avatar: the names of the kit's data palette (`DATA_COLORS`, which a test holds this list to) and never CSS. A writer refuses anything else. */
export const COLORS = ['blue', 'green', 'amber', 'red', 'purple', 'cyan', 'gray'] as const satisfies readonly DataColor[];

export type Color = (typeof COLORS)[number];

const isColor = (value: unknown): value is Color => COLORS.some((color) => color === value);

/**
 * What binds a WRITER and never a reader: the connections that have an entry (the plan's 1,024), the tags of one (the mock's 16), the characters of a tag (64) and of a note (512), and the whole document in bytes of JSON text, which is what the host's accessor counts
 * (it refuses at 512 KiB: the cap leaves room under it, and means the sentence the person reads is this plugin's). The first four do NOT keep the document under the last (1,024 entries of the most they may hold are about 4.9 MB), so the size is a limit that long notes
 * can reach (`identities.test.ts` derives the largest entry and what fits). A write that makes none of them larger than it was is allowed whatever it was, so that a person can take tags away to get out of a document that a limit was passed in.
 */
export const IDENTITY_LIMITS = { entries: 1_024, tags: 16, tag: 64, note: 512, bytes: 448 * 1_024 } as const;

/** What one connection's entry says, as this build reads it: its tags in their order, its note (none when empty) and the color of its avatar (none for the default, which the kit takes from the name). */
export type Identity = {
  readonly tags: readonly string[];
  readonly note: string | undefined;
  readonly color: Color | undefined;
};

/** The control and format characters (bidirectional overrides, zero width, tags), the private-use ones and the lone surrogates: the host drops them from every text it shows (`ui-next/shell/core/fields/text.ts`). */
const DROPPED = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;

/** Text as the host cleans the text it shows (`cleanText`): runs of white space (a line end too) are one space, what cannot be shown is gone, and it is trimmed. A tag and a note are written as this makes them, so that a tag is one line and cannot be disguised. */
export const cleaned = (text: string): string => text.replace(/\s+/g, ' ').replace(DROPPED, '').replace(/ {2,}/g, ' ').trim();

/** Two tags are one tag when they differ only in case: the case is kept for display and never compared. */
export const sameTag = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** An item of a stored `tags` list that this build reads as a tag: text with something in it. The others are kept where they are and are no tag. */
const isTag = (item: unknown): item is string => typeof item === 'string' && cleaned(item) !== '';

function identityOf(entry: unknown): Identity | undefined {
  if (!isObject(entry)) {
    return undefined;
  }

  const { tags = [], note, color } = entry;
  if (!Array.isArray(tags) || (note !== undefined && typeof note !== 'string') || (color !== undefined && typeof color !== 'string')) {
    return undefined;
  }

  return { tags: tags.filter(isTag), note: note === '' ? undefined : note, color: isColor(color) ? color : undefined };
}

export type IdentitiesV1 = {
  readonly version: typeof VERSION;
  /** The `entries` member as it was read: each connection's entry as stored, whether this build reads it or not (kept as it was, never dropped). */
  readonly stored: Readonly<Record<string, unknown>>;
  /** What each connection's entry says, for the entries this build reads. */
  readonly identities: ReadonlyMap<string, Identity>;
  /** The members of the document that this build has no meaning for, kept as they were read and written back as they were. */
  readonly carried: Readonly<Record<string, unknown>>;
};

function make(carried: Readonly<Record<string, unknown>>, stored: Readonly<Record<string, unknown>>): IdentitiesV1 {
  const identities = new Map<string, Identity>();
  for (const [key, entry] of Object.entries(stored)) {
    const identity = identityOf(entry);
    if (identity !== undefined) {
      identities.set(key, identity);
    }
  }

  return { version: VERSION, stored, identities, carried };
}

export const EMPTY: IdentitiesV1 = make({}, {});

/** What admission makes of a stored value (`readRecordDocument`): the identities, or the reason they are not read (and so never written over). */
export function admit(value: unknown): Admission<IdentitiesV1> {
  const read = readRecordDocument(value, 'entries', VERSION);
  if (read.kind === 'unreadable') {
    return read;
  }

  return { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.entries) };
}

/** What the pages say when they cannot change what is stored: one sentence for each reason it could not be read. */
export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved tags and notes were written by a newer version of this plugin, so they are not shown and cannot be changed here.',
  malformed: 'Your saved tags and notes could not be read, so they are not shown and cannot be changed.',
};

/** What a write says when a limit or a rule refuses it: one sentence for each. */
export const REFUSED = {
  key: 'Tags cannot be saved for that connection.',
  entry: 'What is saved for this connection could not be read, so it cannot be changed here.',
  tags: `A connection can have at most ${IDENTITY_LIMITS.tags.toLocaleString('en-US')} tags.`,
  tag: `A tag can have at most ${IDENTITY_LIMITS.tag.toLocaleString('en-US')} characters.`,
  duplicate: 'That tag is already there.',
  note: `A note can have at most ${IDENTITY_LIMITS.note.toLocaleString('en-US')} characters.`,
  color: 'Choose one of the avatar colors.',
  entries: `Tags, notes and colors can be saved for at most ${IDENTITY_LIMITS.entries.toLocaleString('en-US')} connections.`,
  bytes: 'Your saved tags and notes are too large to add to.',
} as const;

/** The JSON that the store holds for the identities: the members of a later slice as they were read, the version and the entries as they were read and changed. */
export const documentOf = ({ stored, carried }: IdentitiesV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, entries: stored });

/** What an operation answers: the document it makes (`current` itself when there is nothing to change), or the sentence of why it cannot be done. */
export type Operation = (current: IdentitiesV1) => IdentitiesV1 | string;

/**
 * The document with one connection's entry as `edit` leaves it (it is given a copy of the entry as stored, to write over); an entry left with nothing in it is taken out. A key a writer may not write (empty, or past `LIMITS.key`) is a sentence, and so is a
 * connection whose entry is stored and not read: it is never written over.
 */
function changed(current: IdentitiesV1, key: string, edit: (entry: Record<string, unknown>) => void): IdentitiesV1 | string {
  if (key === '' || bytesOf(key) - 2 > LIMITS.key) {
    return REFUSED.key;
  }

  const held: unknown = Object.hasOwn(current.stored, key) ? current.stored[key] : undefined;
  if (held !== undefined && !current.identities.has(key)) {
    return REFUSED.entry;
  }

  const entry: Record<string, unknown> = isObject(held) ? { ...held } : {};
  edit(entry);
  const others = Object.entries(current.stored).filter(([other]) => other !== key);
  return make(current.carried, Object.keys(entry).length === 0 ? Object.fromEntries(others) : { ...current.stored, [key]: entry });
}

/**
 * Sets the tags of a connection to `tags`, in their order. Each is written as `cleaned` makes it; one that is empty then is left out, and of two that differ only in case the first is kept. A tag stored for the connection as it is, is as it was whatever its text
 * (a later build or another tool may have written what this one would not), so that the person can change the others; a new one of more than `IDENTITY_LIMITS.tag` characters is a sentence. What the stored list holds that is no tag keeps its place, the tags take
 * the places of the stored tags in order and the rest follow. No tags left takes the member out of the entry. The same tags: nothing to change. The count is held by `refusal`.
 */
export const setTags =
  (key: string, tags: readonly string[]): Operation =>
  (current) => {
    const held = current.identities.get(key)?.tags ?? [];
    const kept: string[] = [];
    for (const tag of tags) {
      const text = held.includes(tag) ? tag : cleaned(tag);
      if (text === '' || kept.some((other) => sameTag(other, text))) {
        continue;
      }

      if (text.length > IDENTITY_LIMITS.tag && !held.includes(text)) {
        return REFUSED.tag;
      }

      kept.push(text);
    }

    if (held.length === kept.length && held.every((tag, at) => tag === kept[at])) {
      return current;
    }

    return changed(current, key, (entry) => {
      const merged: unknown[] = [];
      let next = 0;
      for (const item of Array.isArray(entry.tags) ? (entry.tags as unknown[]) : []) {
        if (!isTag(item)) {
          merged.push(item);
        } else if (next < kept.length) {
          merged.push(kept[next]);
          next += 1;
        }
      }

      merged.push(...kept.slice(next));
      if (merged.length === 0) {
        delete entry.tags;
      } else {
        entry.tags = merged;
      }
    });
  };

/** Sets the note of a connection to `note` as `cleaned` makes it: more than `IDENTITY_LIMITS.note` characters is a sentence, and an empty note takes the member out of the entry. The same note: nothing to change. */
export const setNote =
  (key: string, note: string): Operation =>
  (current) => {
    const text = cleaned(note);
    if (text.length > IDENTITY_LIMITS.note) {
      return REFUSED.note;
    }

    if ((current.identities.get(key)?.note ?? '') === text) {
      return current;
    }

    return changed(current, key, (entry) => {
      if (text === '') {
        delete entry.note;
      } else {
        entry.note = text;
      }
    });
  };

/** Sets the color of a connection's avatar to one of `COLORS` (none is the default, which takes the member out of the entry); anything else, free CSS included, is a sentence. The same color: nothing to change. */
export const setColor =
  (key: string, color: Color | undefined): Operation =>
  (current) => {
    if (color !== undefined && !isColor(color)) {
      return REFUSED.color;
    }

    if (current.identities.get(key)?.color === color) {
      return current;
    }

    return changed(current, key, (entry) => {
      if (color === undefined) {
        delete entry.color;
      } else {
        entry.color = color;
      }
    });
  };

/** Every operation, by name. `identities.test.ts` makes each one over a document that has members and items this build does not know and holds it to returning them as they were: an operation added later is added here, and so to that test. */
export const operations = { setTags, setNote, setColor } as const;

/** Several operations as one change: each is made on what the one before made, and the first sentence stops the rest, so that all are written together or none. */
export const all =
  (...steps: readonly Operation[]): Operation =>
  (current) => {
    let document = current;
    for (const step of steps) {
      const next = step(document);
      if (typeof next === 'string') {
        return next;
      }

      document = next;
    }

    return document;
  };

/** The tags with one more, as a writer keeps the text (`cleaned`): the list itself when there is nothing to add (empty text), else the sentence of why it cannot be added (too long, there already, or one too many). The editor uses it for a tag typed. */
export function withTag(tags: readonly string[], text: string): readonly string[] | string {
  const tag = cleaned(text);
  if (tag === '') {
    return tags;
  }

  if (tag.length > IDENTITY_LIMITS.tag) {
    return REFUSED.tag;
  }

  if (tags.some((other) => sameTag(other, tag))) {
    return REFUSED.duplicate;
  }

  return tags.length >= IDENTITY_LIMITS.tags ? REFUSED.tags : [...tags, tag];
}

/**
 * Whether a write may be made: the limits bind the WRITER. A write that makes the entries, the tags of a connection or the size pass its limit, and makes it larger than it was, is refused with its sentence; one that leaves each no larger than it was is always
 * allowed, even past the limit already (a later build, an older one or another tool took it there). Answers nothing when the write may be made.
 */
export function refusal(before: IdentitiesV1, after: IdentitiesV1): string | undefined {
  const entries = Object.keys(after.stored).length;
  if (entries > IDENTITY_LIMITS.entries && entries > Object.keys(before.stored).length) {
    return REFUSED.entries;
  }

  for (const [key, { tags }] of after.identities) {
    if (tags.length > IDENTITY_LIMITS.tags && tags.length > (before.identities.get(key)?.tags.length ?? 0)) {
      return REFUSED.tags;
    }
  }

  const size = bytesOf(documentOf(after));
  return size > IDENTITY_LIMITS.bytes && size > bytesOf(documentOf(before)) ? REFUSED.bytes : undefined;
}

const kind: Kind<IdentitiesV1> = { admit, written: documentOf, refusal, unreadable: UNREADABLE, tooLarge: REFUSED.bytes };

/** A change of the identities (`changeIn`): an operation applied to what the host holds NOW and written by compare-and-swap. Answers the sentence of why not, or nothing when it came to be. */
export const change = (store: PluginData, operation: Operation): Promise<string | undefined> => changeIn(store, kind, operation);

/** What a page has of the identities. */
export type Identities = {
  /** What each connection's entry says, by key, for the entries this build reads. None while the first read has not answered, and none when what is stored is not read. */
  readonly entries: ReadonlyMap<string, Identity>;
  /** The one sentence a page tells when what is stored is not read (a later version, or not the shape of this version). */
  readonly sentence: string | undefined;
  /** What is stored is not shown and cannot be changed. */
  readonly locked: boolean;
  /** Reads the key once more when the store has not answered or its last read failed, and says why what it holds cannot be taken for what is stored: nothing when it can. An editor opens only after this answers nothing. */
  readonly settle: () => Promise<string | undefined>;
  /** What one connection's entry says in what the store holds NOW, not in what the page last drew: the editor starts from it, so that a draft is never made from what was not read. */
  readonly read: (key: string) => Identity | undefined;
  /** Applies an operation to what the host holds and saves it: answers the sentence of why not, or nothing when it came to be. */
  readonly change: (operation: Operation) => Promise<string | undefined>;
};

export async function settle(store: PluginData): Promise<string | undefined> {
  if (store.getSnapshot().phase !== 'ready') {
    await store.refresh();
  }

  const { phase } = store.getSnapshot();
  return phase === 'ready' ? undefined : phase === 'loading' ? SENTENCES.reading : SENTENCES.unread;
}

/** The identities of this plugin's connections, from the host's saved data and followed across windows, or nothing where the host has no `pluginData` (or the caller is not `enabled`: a page that does not read the key subscribes to nothing): then the pages draw no control of them. */
export function useIdentities(plugin: string, enabled = true): Identities | undefined {
  const { store, snapshot } = useStored(plugin, IDENTITIES_KEY, enabled);
  const admitted = useMemo(() => admit(snapshot.value), [snapshot.value]);
  return useMemo(() => {
    if (store === undefined) {
      return undefined;
    }

    return {
      entries: admitted.kind === 'ready' ? admitted.document.identities : EMPTY.identities,
      sentence: admitted.kind === 'unreadable' ? UNREADABLE[admitted.why] : undefined,
      locked: admitted.kind === 'unreadable',
      settle: () => settle(store),
      read: (key: string) => {
        const held = admit(store.getSnapshot().value);
        return held.kind === 'ready' ? held.document.identities.get(key) : undefined;
      },
      change: (operation: Operation) => change(store, operation),
    };
  }, [store, admitted]);
}
